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
  return {
    id: 'outbox-event-id',
    keyId: 'internal-key-id',
    event: 'CREATE',
    payload: {
      keyId: KEY_ID,
      organizationId: ORG_ID,
      projectId: null,
      environmentId: null,
      secretHash: SECRET_HASH,
      version: 1,
      expiresAt: null,
    },
    status: 'PROCESSING',
    attempts: 1,
    maxAttempts: 3,
    version: 1,
    createdAt: new Date('2026-11-26T12:00:00.000Z'),
    updatedAt: new Date('2026-11-26T12:00:00.000Z'),
    claimedAt: new Date('2026-11-26T12:00:00.000Z'),
    completedAt: null,
    nextAttemptAt: null,
    lastError: null,
    reconciledAt: null,
    ...overrides,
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
  const evalMock = mockFn<EvalMock>().mockResolvedValue(1);
  const pipeline: MockPipeline = {
    hset: jest.fn<(...args: never[]) => MockPipeline>(),
    sadd: jest.fn<(...args: never[]) => MockPipeline>(),
    exec: mockFn<() => Promise<unknown[]>>().mockResolvedValue([]),
  };

  const redisClient = {
    status: 'ready' as string,
    eval: evalMock,
    set: mockFn().mockResolvedValue('OK'),
    get: mockFn(),
    del: mockFn().mockResolvedValue(1),
    scan: mockFn().mockResolvedValue(['0', []]),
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
      async <T>(callback: (tx: typeof transactionClient) => Promise<T>) =>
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
});
