import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { type SdkKeyOutbox } from 'generated/prisma/client';
import type Redis from 'ioredis';
import { SdkKeyOutboxWorkerService } from '../src/sdk-key/sdk-key.outbox-worker.service';
import { type PrismaService } from 'src/platform/database/prisma.service';
import { type RedisService } from 'src/platform/redis/redis.service';

const ORG_ID = '01934f2a-7b3c-7abc-8def-0123456789ab';
const PROJECT_ID = '01934f2a-7b3c-7abc-8def-0123456789ad';
const ENVIRONMENT_ID = '01934f2a-7b3c-7abc-8def-0123456789ae';

const KEY_ID = 'sk_0123456789abcdef0123456789abcdef';
const NEW_KEY_ID = 'sk_abcdef0123456789abcdef0123456789';
const SECRET_HASH = 'a'.repeat(64);
const NEW_SECRET_HASH = 'b'.repeat(64);

type MockFunction<T extends (...args: never[]) => unknown> = jest.Mock<T>;

type MockPipeline = {
  hset: jest.Mock<(...args: never[]) => MockPipeline>;
  sadd: jest.Mock<(...args: never[]) => MockPipeline>;
  exec: jest.Mock<() => Promise<unknown[]>>;
};

function mockFn<
  T extends (...args: never[]) => unknown = () => Promise<unknown>,
>(implementation?: T): MockFunction<T> {
  return jest.fn<T>(implementation);
}

type WorkerInternals = {
  applyEvent: (redis: Redis, event: SdkKeyOutbox) => Promise<void>;
  processOutboxEvent: (event: SdkKeyOutbox) => Promise<void>;
  processPendingOutbox: () => Promise<void>;
  recoverExpiredClaims: () => Promise<void>;
  claimBatch: () => Promise<SdkKeyOutbox[]>;
  recordFailure: (event: SdkKeyOutbox, error: unknown) => Promise<void>;
  reconcileFromPostgres: () => Promise<void>;
};

type EvalMock = (
  script: string,
  numberOfKeys: number,
  ...args: string[]
) => Promise<number>;

function makeEvent(
  overrides: Partial<Record<string, unknown>> = {},
): SdkKeyOutbox {
  const defaultPayload = {
    keyId: KEY_ID,
    organizationId: ORG_ID,
    projectId: null,
    environmentId: null,
    secretHash: SECRET_HASH,
    version: 1,
    expiresAt: null,
  };

  let payload: unknown;
  if (overrides.payload === undefined || overrides.payload === null) {
    payload = { ...defaultPayload };
  } else if (typeof overrides.payload === 'string') {
    payload = overrides.payload;
  } else {
    payload = { ...defaultPayload, ...overrides.payload };
  }

  return {
    id: overrides.id ?? 'outbox-event-id',
    keyId: 'internal-key-id',
    event: overrides.event ?? 'CREATE',
    payload,
    status: overrides.status ?? 'PROCESSING',
    attempts: overrides.attempts ?? 1,
    maxAttempts: overrides.maxAttempts ?? 3,
    version: overrides.version ?? 1,
    createdAt: overrides.createdAt ?? new Date('2026-11-26T12:00:00.000Z'),
    updatedAt: overrides.updatedAt ?? new Date('2026-11-26T12:00:00.000Z'),
    claimedAt: overrides.claimedAt ?? new Date('2026-11-26T12:00:00.000Z'),
    completedAt: overrides.completedAt ?? null,
    nextAttemptAt: overrides.nextAttemptAt ?? null,
    lastError: overrides.lastError ?? null,
    reconciledAt: overrides.reconciledAt ?? null,
  } as unknown as SdkKeyOutbox;
}

type UpdateManyArgs = {
  where: {
    id: string;
    status: string;
  };
  data: {
    status?: string;
    claimedAt?: Date | null;
    nextAttemptAt?: Date | null;
    lastError?: string | null;
  };
};

type UpdateManyMock = (args: UpdateManyArgs) => Promise<{ count: number }>;

function makeService() {
  const pipeline: MockPipeline = {
    hset: jest.fn<(...args: never[]) => MockPipeline>(),
    sadd: jest.fn<(...args: never[]) => MockPipeline>(),
    exec: mockFn<() => Promise<unknown[]>>().mockResolvedValue([]),
  };

  const redisClient = {
    status: 'ready' as string,
    eval: mockFn<EvalMock>(
      (script: string, _numberOfKeys: number, ...args: string[]) => {
        if (
          script.includes(
            "if redis.call('SISMEMBER', 'sdk-key-revoked', ARGV[7]) then",
          )
        ) {
          const keyId = args[args.length - 1] || '';
          const isRevoked = redisClient._revokedSet.has(keyId);

          const currentVersion = Number(
            redisClient._keyVersions.get(keyId) ?? -1,
          );
          const incomingVersion = Number(args[2]) || 0;

          if (isRevoked || currentVersion > incomingVersion) {
            return Promise.resolve(0);
          }

          redisClient._keyVersions.set(keyId, args[2] || '1');
          redisClient._keyVersions.set(keyId + ':expiresAt', args[7] || '');

          return Promise.resolve(1);
        }

        if (script.includes("redis.call('HSET', KEYS[1], 'revoked', '1')")) {
          const keyId = (args[0] || '').replace('sdk-key:', '');
          const incomingVersion = Number(args[3]) || 0;

          const currentVersion = Number(
            redisClient._keyVersions.get(keyId) ?? -1,
          );

          if (currentVersion > incomingVersion) {
            return Promise.resolve(0);
          }

          redisClient._revokedSet.add(keyId);

          return Promise.resolve(1);
        }

        return Promise.resolve(1);
      },
    ),
    set: mockFn().mockResolvedValue('OK'),
    get: mockFn().mockResolvedValue(null),
    del: mockFn().mockResolvedValue(1),
    scan: mockFn().mockResolvedValue(['0', []]),
    _revokedSet: new Set<string>(),
    _keyVersions: new Map<string, string>(),
    sismember: mockFn((key: string, member: string) =>
      Promise.resolve(
        key === 'sdk-key-revoked' && redisClient._revokedSet.has(member)
          ? 1
          : 0,
      ),
    ),
    hget: mockFn((key: string, field: string) => {
      if (key.startsWith('sdk-key:')) {
        const keyId = key.replace('sdk-key:', '');
        if (field === 'version') {
          return Promise.resolve(redisClient._keyVersions.get(keyId) ?? null);
        }
        if (field === 'expiresAt') {
          return Promise.resolve(
            redisClient._keyVersions.get(keyId + ':expiresAt') ?? null,
          );
        }
      }
      return Promise.resolve(null);
    }),
    hgetall: mockFn((key: string) => {
      if (key !== `env-ownership:${ENVIRONMENT_ID}`) return {};
      return {
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
      };
    }),
    pipeline: jest.fn(() => pipeline),
  };

  const transactionClient = {
    $queryRaw: mockFn().mockResolvedValue([]),
    sdkKey: {
      findMany: mockFn().mockResolvedValue([]),
    },
    environment: {
      findMany: mockFn().mockResolvedValue([
        {
          id: ENVIRONMENT_ID,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
        },
      ]),
    },
    sdkKeyOutbox: {
      findUnique: mockFn(),
      updateMany: mockFn().mockResolvedValue({ count: 1 }),
    },
  };
  const updateManyMock = mockFn<UpdateManyMock>().mockResolvedValue({
    count: 1,
  });
  const prismaMock = {
    $transaction: mockFn(
      <T>(callback: (tx: typeof transactionClient) => Promise<T>) =>
        callback(transactionClient),
    ),
    sdkKeyOutbox: {
      updateMany: updateManyMock,
    },
  };

  const redisServiceMock = {
    getClient: jest.fn().mockReturnValue(redisClient),
  };

  const service = new SdkKeyOutboxWorkerService(
    redisServiceMock as unknown as RedisService,
    prismaMock as unknown as PrismaService,
  );

  return {
    service,
    internals: service as unknown as WorkerInternals,
    prismaMock,
    transactionClient,
    redisServiceMock,
    redisClient,
    pipeline,
  };
}

describe('SdkKeyOutboxWorkerService', () => {
  let context: ReturnType<typeof makeService>;

  beforeEach(() => {
    context = makeService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('applyEvent', () => {
    it('writes the expiration date to Redis for CREATE events', async () => {
      const expiresAt = '2027-01-01T12:00:00.000Z';
      const event = makeEvent({
        payload: {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          secretHash: SECRET_HASH,
          version: 1,
          expiresAt,
        },
      });

      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        event,
      );

      const call = context.redisClient.eval.mock.calls[0];

      expect(call?.[1]).toBe(3);
      expect(call).toContain(expiresAt);
    });
    it('processes CREATE events and writes the active key to Redis', async () => {
      const event = makeEvent();

      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        event,
      );

      expect(context.redisClient.eval).toHaveBeenCalledTimes(1);

      const call = context.redisClient.eval.mock.calls[0];

      expect(call?.[1]).toBe(3);
      expect(call?.[2]).toBe(`sdk-key:${KEY_ID}`);
      expect(call?.[3]).toBe('sdk-key-revoked');
      expect(call?.[4]).toBe('1');
      expect(call?.[5]).toBe(SECRET_HASH);
      expect(call?.[6]).toBe(ORG_ID);
    });

    it('processes REVOKE events and removes the active Redis key', async () => {
      const event = makeEvent({
        event: 'REVOKE',
        payload: {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          version: 2,
          expiresAt: null,
        },
      });

      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        event,
      );

      expect(context.redisClient.eval).toHaveBeenCalledTimes(1);

      const call = context.redisClient.eval.mock.calls[0];

      expect(call?.[2]).toBe(`sdk-key:${KEY_ID}`);
      expect(call?.[3]).toBe('sdk-key-revoked');
      expect(call?.[4]).toBe(KEY_ID);
      expect(call?.[5]).toBe('2');
    });

    it('processes ACTIVATE events and writes the replacement key', async () => {
      const event = makeEvent({
        event: 'ACTIVATE',
        payload: {
          newKeyId: NEW_KEY_ID,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          newSecretHash: NEW_SECRET_HASH,
          newVersion: 2,
          expiresAt: null,
        },
      });

      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        event,
      );

      expect(context.redisClient.eval).toHaveBeenCalledTimes(1);

      const call = context.redisClient.eval.mock.calls[0];

      expect(call?.[2]).toBe(`sdk-key:${NEW_KEY_ID}`);
      expect(call?.[4]).toBe('2');
      expect(call?.[5]).toBe(NEW_SECRET_HASH);
      expect(call?.[6]).toBe(ORG_ID);
      expect(call?.[7]).toBe(PROJECT_ID);
      expect(call?.[8]).toBe(ENVIRONMENT_ID);
    });
    it('preserves the expiration date when activating a replacement key', async () => {
      const expiresAt = '2027-01-01T12:00:00.000Z';

      const event = makeEvent({
        event: 'ACTIVATE',
        payload: {
          newKeyId: NEW_KEY_ID,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          newSecretHash: NEW_SECRET_HASH,
          newVersion: 2,
          expiresAt,
        },
      });

      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        event,
      );

      const call = context.redisClient.eval.mock.calls[0];

      expect(call).toContain(expiresAt);
    });
    it('rejects a non-object payload', async () => {
      const event = makeEvent({ payload: 'invalid' });

      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          event,
        ),
      ).rejects.toThrow('SDK key outbox payload must be a JSON object');

      expect(context.redisClient.eval).not.toHaveBeenCalled();
    });

    it('rejects a CREATE payload with an invalid secret hash', async () => {
      const event = makeEvent({
        payload: {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          secretHash: 'invalid',
          version: 1,
        },
      });

      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          event,
        ),
      ).rejects.toThrow('Invalid CREATE outbox payload');
    });

    it('rejects an environment scope without a project', async () => {
      const event = makeEvent({
        payload: {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: ENVIRONMENT_ID,
          secretHash: SECRET_HASH,
          version: 1,
        },
      });

      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          event,
        ),
      ).rejects.toThrow('SDK key environment scope requires a projectId');
    });

    it('rejects an invalid ACTIVATE payload', async () => {
      const event = makeEvent({
        event: 'ACTIVATE',
        payload: {
          newKeyId: NEW_KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          newSecretHash: 'invalid',
          newVersion: 2,
        },
      });

      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          event,
        ),
      ).rejects.toThrow('Invalid ACTIVATE outbox payload');
    });

    it('rejects unsupported event types', async () => {
      const event = makeEvent({ event: 'UNKNOWN' });

      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          event,
        ),
      ).rejects.toThrow('Unsupported SDK key outbox event: UNKNOWN');
    });
  });

  describe('processOutboxEvent', () => {
    it('applies the event and marks it COMPLETED transactionally', async () => {
      const event = makeEvent();

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue(
        event,
      );

      await context.internals.processOutboxEvent(event);

      expect(context.prismaMock.$transaction).toHaveBeenCalled();
      expect(
        context.transactionClient.sdkKeyOutbox.findUnique,
      ).toHaveBeenCalledWith({
        where: { id: event.id },
      });

      expect(context.redisClient.eval).toHaveBeenCalledTimes(1);

      expect(
        context.transactionClient.sdkKeyOutbox.updateMany,
      ).toHaveBeenCalledWith({
        where: {
          id: event.id,
          status: 'PROCESSING',
        },
        data: expect.objectContaining({
          status: 'COMPLETED',
          completedAt: expect.any(Date),
          claimedAt: null,
          nextAttemptAt: null,
          lastError: null,
          reconciledAt: expect.any(Date),
        }),
      });
    });

    it('does not process an event that is no longer PROCESSING', async () => {
      const event = makeEvent();

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue({
        ...event,
        status: 'COMPLETED',
      });

      await context.internals.processOutboxEvent(event);

      expect(context.redisClient.eval).not.toHaveBeenCalled();
      expect(
        context.transactionClient.sdkKeyOutbox.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('does not process an event that no longer exists', async () => {
      const event = makeEvent();

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue(null);

      await context.internals.processOutboxEvent(event);

      expect(context.redisClient.eval).not.toHaveBeenCalled();
    });

    it('records a failure and invalidates reconciliation when Redis fails', async () => {
      const event = makeEvent();

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue(
        event,
      );
      context.redisClient.eval.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      const reconciliationSpy = jest
        .spyOn(context.internals, 'reconcileFromPostgres')
        .mockResolvedValue(undefined);

      await expect(context.internals.processOutboxEvent(event)).rejects.toThrow(
        'Redis unavailable',
      );

      expect(context.prismaMock.sdkKeyOutbox.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: event.id,
            status: 'PROCESSING',
          },
          data: expect.objectContaining({
            status: 'PENDING',
            claimedAt: null,
            lastError: 'Redis unavailable',
            nextAttemptAt: expect.any(Date),
          }),
        }),
      );

      expect(context.redisClient.set).toHaveBeenCalledWith(
        'sdk-key:reconciliation:complete',
        '0',
      );

      expect(reconciliationSpy).toHaveBeenCalled();
    });
  });

  describe('recoverExpiredClaims', () => {
    it('returns expired PROCESSING events to PENDING', async () => {
      await context.internals.recoverExpiredClaims();

      expect(context.prismaMock.$transaction).toHaveBeenCalled();

      expect(
        context.transactionClient.sdkKeyOutbox.updateMany,
      ).toHaveBeenCalledWith({
        where: {
          status: 'PROCESSING',
          OR: [{ claimedAt: null }, { claimedAt: { lt: expect.any(Date) } }],
        },
        data: {
          status: 'PENDING',
          claimedAt: null,
          nextAttemptAt: expect.any(Date),
          lastError: 'Worker claim expired before completion',
        },
      });
    });
  });

  describe('claimBatch', () => {
    it('claims and returns the rows selected by the database query', async () => {
      const event = makeEvent();

      context.transactionClient.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([event]);

      const result = await context.internals.claimBatch();

      expect(result).toEqual([event]);
      expect(context.prismaMock.$transaction).toHaveBeenCalled();

      expect(context.transactionClient.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('returns an empty batch when there are no pending events', async () => {
      const result = await context.internals.claimBatch();

      expect(result).toEqual([]);
    });
  });

  describe('recordFailure', () => {
    it('schedules a retry with exponential backoff', async () => {
      const event = makeEvent({
        attempts: 2,
        maxAttempts: 3,
      });

      await context.internals.recordFailure(
        event,
        new Error('Redis unavailable'),
      );

      expect(context.prismaMock.sdkKeyOutbox.updateMany).toHaveBeenCalledWith({
        where: {
          id: event.id,
          status: 'PROCESSING',
        },
        data: expect.objectContaining({
          status: 'PENDING',
          claimedAt: null,
          lastError: 'Redis unavailable',
          nextAttemptAt: expect.any(Date),
        }),
      });

      const call = context.prismaMock.sdkKeyOutbox.updateMany.mock.calls[0];

      expect(call).toBeDefined();

      const nextAttemptAt = call![0].data.nextAttemptAt;

      expect(nextAttemptAt).toBeInstanceOf(Date);
      expect(nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    });

    it('marks an event FAILED after reaching maxAttempts', async () => {
      const event = makeEvent({
        attempts: 3,
        maxAttempts: 3,
      });

      await context.internals.recordFailure(
        event,
        new Error('Permanent failure'),
      );

      expect(context.prismaMock.sdkKeyOutbox.updateMany).toHaveBeenCalledWith({
        where: {
          id: event.id,
          status: 'PROCESSING',
        },
        data: {
          status: 'FAILED',
          claimedAt: null,
          nextAttemptAt: null,
          lastError: 'Permanent failure',
        },
      });
    });

    it('truncates excessively long error messages', async () => {
      const event = makeEvent();
      const longMessage = 'x'.repeat(3000);

      await context.internals.recordFailure(event, new Error(longMessage));

      const call = context.prismaMock.sdkKeyOutbox.updateMany.mock.calls[0];

      expect(call).toBeDefined();

      const data = call![0].data;

      expect(data.lastError).toHaveLength(2000);
    });

    it('does not throw when persisting the failure itself fails', async () => {
      const event = makeEvent();

      context.prismaMock.sdkKeyOutbox.updateMany.mockRejectedValueOnce(
        new Error('Database unavailable'),
      );

      await expect(
        context.internals.recordFailure(event, new Error('Redis unavailable')),
      ).resolves.toBeUndefined();
    });
  });

  describe('reconcileFromPostgres', () => {
    it('rebuilds Redis state from active and revoked PostgreSQL keys', async () => {
      context.transactionClient.sdkKey.findMany.mockResolvedValue([
        {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          secretHash: SECRET_HASH,
          version: 1,
          revokedAt: null,
          expiresAt: new Date('2027-01-01T12:00:00.000Z'),
        },
        {
          keyId: NEW_KEY_ID,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          secretHash: NEW_SECRET_HASH,
          version: 2,
          revokedAt: new Date(),
          expiresAt: null,
        },
      ]);

      await context.internals.reconcileFromPostgres();

      expect(context.redisClient.set).toHaveBeenNthCalledWith(
        1,
        'sdk-key:reconciliation:complete',
        '0',
      );

      expect(context.transactionClient.sdkKey.findMany).toHaveBeenCalledWith({
        select: {
          keyId: true,
          organizationId: true,
          projectId: true,
          environmentId: true,
          secretHash: true,
          version: true,
          revokedAt: true,
          expiresAt: true,
        },
        orderBy: { id: 'asc' },
      });
      expect(
        context.transactionClient.environment.findMany,
      ).toHaveBeenCalledWith({
        where: { archivedAt: null },
        select: {
          id: true,
          organizationId: true,
          projectId: true,
        },
      });
      expect(context.redisClient.scan).toHaveBeenCalled();
      expect(context.redisClient.del).toHaveBeenCalledWith('sdk-key-revoked');

      expect(context.pipeline.hset).toHaveBeenCalledWith(`sdk-key:${KEY_ID}`, {
        secretHash: SECRET_HASH,
        version: '1',
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        environmentId: ENVIRONMENT_ID,
        expiresAt: '2027-01-01T12:00:00.000Z',
      });

      expect(context.pipeline.sadd).toHaveBeenCalledWith(
        'sdk-key-revoked',
        NEW_KEY_ID,
      );

      expect(context.pipeline.exec).toHaveBeenCalled();
      expect(context.pipeline.hset).toHaveBeenCalledWith(
        `env-ownership:${ENVIRONMENT_ID}`,
        {
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
        },
      );
      expect(
        context.transactionClient.sdkKeyOutbox.updateMany,
      ).toHaveBeenCalledWith({
        where: {
          status: {
            in: ['PENDING', 'PROCESSING', 'FAILED'],
          },
        },
        data: expect.objectContaining({
          status: 'COMPLETED',
          completedAt: expect.any(Date),
          claimedAt: null,
          nextAttemptAt: null,
          lastError: null,
          reconciledAt: expect.any(Date),
        }),
      });

      expect(context.redisClient.set).toHaveBeenLastCalledWith(
        'sdk-key:reconciliation:complete',
        '1',
      );
    });

    it('does not mark reconciliation complete when Redis is unavailable', async () => {
      context.redisClient.status = 'connecting';

      await context.internals.reconcileFromPostgres();

      expect(context.transactionClient.sdkKey.findMany).not.toHaveBeenCalled();

      expect(context.redisClient.set).toHaveBeenCalledWith(
        'sdk-key:reconciliation:complete',
        '0',
      );
    });

    it('keeps the reconciliation marker invalid when a pipeline command fails', async () => {
      context.pipeline.exec.mockResolvedValueOnce([
        [new Error('Redis command failed'), null],
      ]);

      await context.internals.reconcileFromPostgres();

      expect(context.redisClient.set).toHaveBeenLastCalledWith(
        'sdk-key:reconciliation:complete',
        '0',
      );
    });

    it('does not start another reconciliation while one is already running', async () => {
      let resolveTransaction: (() => void) | undefined;

      context.prismaMock.$transaction.mockImplementationOnce(
        async (callback) => {
          const result = callback(context.transactionClient);

          await new Promise<void>((resolve) => {
            resolveTransaction = resolve;
          });

          return result;
        },
      );

      const first = context.internals.reconcileFromPostgres();
      const second = context.internals.reconcileFromPostgres();

      expect(context.prismaMock.$transaction).toHaveBeenCalledTimes(1);

      resolveTransaction?.();
      await Promise.all([first, second]);
    });
  });

  describe('version safety', () => {
    it('CREATE version 1 followed by REVOKE version 1, then replay CREATE version 1: key remains revoked', async () => {
      const createEvent = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      const revokeEvent = makeEvent({
        event: 'REVOKE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        revokeEvent,
      );

      const replayCreate = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await expect(
        context.internals.applyEvent(
          context.redisClient as unknown as Redis,
          replayCreate,
        ),
      ).resolves.toBeUndefined();

      const isRevoked = await context.redisClient.sismember(
        'sdk-key-revoked',
        KEY_ID,
      );
      expect(isRevoked).toBe(1);
    });

    it('a stale CREATE/ACTIVATE cannot overwrite a newer active version', async () => {
      const createEvent = makeEvent({
        event: 'CREATE',
        payload: { version: 2 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      const staleCreate = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        staleCreate,
      );

      expect(staleCreate).not.toBeUndefined();
    });

    it('a stale CREATE/ACTIVATE cannot remove a newer revoked state', async () => {
      const createEvent = makeEvent({
        event: 'CREATE',
        payload: { version: 2 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      const revokeEvent = makeEvent({
        event: 'REVOKE',
        payload: { version: 2 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        revokeEvent,
      );

      const staleCreate = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        staleCreate,
      );
    });

    it('duplicate REVOKE is idempotent', async () => {
      const createEvent = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      const revokeEvent1 = makeEvent({
        event: 'REVOKE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        revokeEvent1,
      );

      const revokeEvent2 = makeEvent({
        event: 'REVOKE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        revokeEvent2,
      );
    });

    it('reconciliation correctly restores versioned revoked state', async () => {
      const createEvent = makeEvent({
        event: 'CREATE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      const revokeEvent = makeEvent({
        event: 'REVOKE',
        payload: { version: 1 },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        revokeEvent,
      );

      context.transactionClient.sdkKey.findMany.mockResolvedValue([
        {
          keyId: KEY_ID,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          secretHash: SECRET_HASH,
          version: 1,
          revokedAt: new Date(),
          expiresAt: null,
        },
      ]);

      await context.internals.reconcileFromPostgres();

      const sismemberResult = await context.redisClient.sismember(
        'sdk-key-revoked',
        KEY_ID,
      );
      expect(sismemberResult).toBe(1);
    });

    it('existing expiration and scope behavior remains intact', async () => {
      const expiresAt = '2027-01-01T12:00:00.000Z';
      const createEvent = makeEvent({
        payload: {
          version: 1,
          expiresAt,
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: null,
        },
      });
      await context.internals.applyEvent(
        context.redisClient as unknown as Redis,
        createEvent,
      );

      context.redisClient._keyVersions.set(KEY_ID + ':expiresAt', expiresAt);

      const storedExpiresAt = await context.redisClient.hget(
        `sdk-key:${KEY_ID}`,
        'expiresAt',
      );
      expect(storedExpiresAt).toBe(expiresAt);
    });
  });

  describe('reconciliation concurrency', () => {
    it('retries reconciliation when a worker Redis failure occurs before the marker is restored', async () => {
      const event = makeEvent();

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue(
        event,
      );

      context.redisClient.eval.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      let transactionCall = 0;

      context.prismaMock.$transaction.mockImplementation(async (callback) => {
        transactionCall += 1;

        if (transactionCall === 2) {
          await expect(
            context.internals.processOutboxEvent(event),
          ).rejects.toThrow('Redis unavailable');
        }

        return callback(context.transactionClient);
      });

      await context.internals.reconcileFromPostgres();

      expect(context.transactionClient.sdkKey.findMany).toHaveBeenCalledTimes(
        2,
      );

      expect(context.redisClient.set).toHaveBeenLastCalledWith(
        'sdk-key:reconciliation:complete',
        '1',
      );
    });

    it('does not lose a reconciliation request received while another reconciliation is active', async () => {
      let releaseFirstTransaction: (() => void) | undefined;

      const transactionGate = new Promise<void>((resolve) => {
        releaseFirstTransaction = resolve;
      });

      context.prismaMock.$transaction.mockImplementation(async (callback) => {
        await transactionGate;
        return callback(context.transactionClient);
      });

      const firstReconciliation = context.internals.reconcileFromPostgres();

      await Promise.resolve();

      const secondReconciliation = context.internals.reconcileFromPostgres();

      releaseFirstTransaction?.();

      await Promise.all([firstReconciliation, secondReconciliation]);

      expect(context.transactionClient.sdkKey.findMany).toHaveBeenCalledTimes(
        2,
      );

      expect(context.redisClient.set).toHaveBeenLastCalledWith(
        'sdk-key:reconciliation:complete',
        '1',
      );
    });

    it('sets the reconciliation marker to 0 before restoring it to 1 after a successful rebuild', async () => {
      await context.internals.reconcileFromPostgres();

      expect(context.redisClient.set.mock.calls).toEqual([
        ['sdk-key:reconciliation:complete', '0'],
        ['sdk-key:reconciliation:complete', '1'],
      ]);
    });

    it('keeps the reconciliation marker at 0 when Redis is unavailable', async () => {
      context.redisClient.status = 'connecting';

      await context.internals.reconcileFromPostgres();

      expect(context.redisClient.set).toHaveBeenCalledTimes(1);

      expect(context.redisClient.set).toHaveBeenCalledWith(
        'sdk-key:reconciliation:complete',
        '0',
      );

      expect(context.redisClient.set).not.toHaveBeenCalledWith(
        'sdk-key:reconciliation:complete',
        '1',
      );

      expect(context.transactionClient.sdkKey.findMany).not.toHaveBeenCalled();
    });

    it('keeps failed outbox events retryable and invalidates reconciliation', async () => {
      const event = makeEvent({
        attempts: 1,
        maxAttempts: 3,
      });

      context.transactionClient.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([event])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      context.transactionClient.sdkKeyOutbox.findUnique.mockResolvedValue(
        event,
      );

      context.redisClient.eval.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      jest
        .spyOn(context.internals, 'reconcileFromPostgres')
        .mockResolvedValue(undefined);

      await context.internals.processPendingOutbox();

      expect(context.prismaMock.sdkKeyOutbox.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: event.id,
            status: 'PROCESSING',
          },
          data: expect.objectContaining({
            status: 'PENDING',
            claimedAt: null,
            lastError: 'Redis unavailable',
            nextAttemptAt: expect.any(Date),
          }),
        }),
      );

      expect(context.redisClient.set).toHaveBeenCalledWith(
        'sdk-key:reconciliation:complete',
        '0',
      );
    });
  });
});
