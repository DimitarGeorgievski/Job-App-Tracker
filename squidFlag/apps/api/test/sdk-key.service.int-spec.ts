import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createHmac } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { SdkKeyService } from '../src/sdk-key/sdk-key.service';
import { type PrismaService } from '../src/platform/database/prisma.service';
import { type RedisService } from '../src/platform/redis/redis.service';
import type { AppEnv } from '../src/platform/config/env.schema';

const ORG_ID = '01934f2a-7b3c-7abc-8def-0123456789ab';
const USER_ID = '01934f2a-7b3c-7abc-8def-0123456789ac';
const PROJECT_ID = '01934f2a-7b3c-7abc-8def-0123456789ad';
const ENVIRONMENT_ID = '01934f2a-7b3c-7abc-8def-0123456789ae';
const PEPPER = 'a'.repeat(32);

const mockEnv = { SDK_KEY_PEPPER: PEPPER } as AppEnv;

function getCallData<
  TArgs extends [{ data: Record<string, unknown> }],
  TResult,
>(
  mock: jest.Mock<(...args: TArgs) => TResult>,
  index = 0,
): Record<string, unknown> {
  const call = mock.mock.calls[index];

  if (!call) {
    throw new Error('Expected mock call with data argument');
  }

  return call[0].data;
}

type KeyRecord = {
  id: string;
  keyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  secretHash: string;
  version: number;
  createdByUserId: string;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function makeKey(overrides: Partial<KeyRecord> = {}): KeyRecord {
  const now = new Date('2026-11-26T12:00:00.000Z');

  return {
    id: 'internal-key-id',
    keyId: 'sk_existing',
    organizationId: ORG_ID,
    projectId: null,
    environmentId: null,
    secretHash: 'a'.repeat(64),
    version: 1,
    createdByUserId: USER_ID,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

type MockFunction<TArgs extends unknown[], TResult> = jest.Mock<
  (...args: TArgs) => TResult
>;

function typedMock<TArgs extends unknown[], TResult>(
  implementation?: (...args: TArgs) => TResult,
): MockFunction<TArgs, TResult> {
  return jest.fn(implementation);
}

type CreateKeyArgs = {
  data: Record<string, unknown>;
};

type UpdateKeyArgs = {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
};

type TransactionCallback = (tx: typeof transactionClient) => Promise<unknown>;

const transactionClient = {
  sdkKey: {
    create: typedMock<[CreateKeyArgs], KeyRecord>(({ data }) => ({
      ...makeKey(),
      ...data,
    })),

    update: typedMock<[UpdateKeyArgs], KeyRecord>(({ where, data }) => ({
      ...makeKey(),
      ...where,
      ...data,
    })),

    updateMany: typedMock<
      [
        {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        },
      ],
      Promise<{ count: number }>
    >(() => Promise.resolve({ count: 1 })),

    findUnique: typedMock<[], Promise<KeyRecord | null>>(() =>
      Promise.resolve(null),
    ),

    findMany: typedMock<[], Promise<KeyRecord[]>>(() => Promise.resolve([])),
  },

  sdkKeyOutbox: {
    create: typedMock<
      [{ data: Record<string, unknown> }],
      Promise<{ id: string }>
    >(() => Promise.resolve({ id: 'outbox-record' })),
  },
  auditLog: {
    create: typedMock<
      [{ data: Record<string, unknown> }],
      Promise<{ id: string }>
    >(() => Promise.resolve({ id: 'audit-record' })),
  },
};

function makeService() {
  const redisClient = {
    hset: typedMock<[string, Record<string, unknown>], Promise<string>>(() =>
      Promise.resolve('OK'),
    ),
    hget: typedMock<[string, string], Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    sadd: typedMock<[string, string], Promise<number>>(() =>
      Promise.resolve(1),
    ),
  };

  const prismaMock = {
    $transaction: typedMock<[TransactionCallback], Promise<unknown>>(
      (callback) => callback(transactionClient),
    ),

    membership: {
      findMany: typedMock<
        [Record<string, unknown>],
        Promise<Array<{ organizationId: string; userId: string }>>
      >(() => Promise.resolve([{ organizationId: ORG_ID, userId: USER_ID }])),
    },

    sdkKey: {
      create: typedMock<[Record<string, unknown>], Promise<KeyRecord>>(() =>
        Promise.resolve(makeKey()),
      ),
      findMany: typedMock<[Record<string, unknown>], Promise<KeyRecord[]>>(() =>
        Promise.resolve([]),
      ),
      findUnique: typedMock<
        [Record<string, unknown>],
        Promise<KeyRecord | null>
      >(() => Promise.resolve(null)),
      update: typedMock<[Record<string, unknown>], Promise<KeyRecord>>(() =>
        Promise.resolve(makeKey()),
      ),
    },

    sdkKeyOutbox: {
      create: typedMock<[Record<string, unknown>], Promise<{ id: string }>>(
        () => Promise.resolve({ id: 'outbox-record' }),
      ),
    },
  } as unknown as PrismaService & {
    $transaction: MockFunction<[TransactionCallback], Promise<unknown>>;
    membership: {
      findMany: MockFunction<
        [Record<string, unknown>],
        Promise<Array<{ organizationId: string; userId: string }>>
      >;
    };
    sdkKey: {
      create: MockFunction<[Record<string, unknown>], Promise<KeyRecord>>;
      findMany: MockFunction<[Record<string, unknown>], Promise<KeyRecord[]>>;
      findUnique: MockFunction<
        [Record<string, unknown>],
        Promise<KeyRecord | null>
      >;
      update: MockFunction<[Record<string, unknown>], Promise<KeyRecord>>;
    };
    sdkKeyOutbox: {
      create: MockFunction<[Record<string, unknown>], Promise<{ id: string }>>;
    };
  };

  const redisMock = {
    getClient: typedMock<[], typeof redisClient>(() => redisClient),
  } as unknown as RedisService & {
    getClient: MockFunction<[], typeof redisClient>;
  };

  return {
    service: new SdkKeyService(prismaMock, mockEnv),
    prismaMock,
    redisMock,
    redisClient,
    transactionClient,
  };
}

describe('SdkKeyService integration-style tests', () => {
  let context: ReturnType<typeof makeService>;
  let service: SdkKeyService;

  beforeEach(() => {
    context = makeService();
    service = context.service;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createKey', () => {
    it('creates an organization-scoped key and persists its outbox event', async () => {
      const result = await service.createKey(ORG_ID, USER_ID);

      expect(result.keyId).toMatch(/^sk_[0-9a-f]{32}$/);
      expect(result.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.version).toBe(1);
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(1);
      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        1,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(1);

      const keyCreateCall = getCallData(
        context.transactionClient.sdkKey.create,
      );

      expect(keyCreateCall).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          createdByUserId: USER_ID,
          version: 1,
        }),
      );
      expect(keyCreateCall.projectId ?? null).toBeNull();
      expect(keyCreateCall.environmentId ?? null).toBeNull();

      const outboxCall = getCallData(
        context.transactionClient.sdkKeyOutbox.create,
      );
      expect(outboxCall).toEqual(
        expect.objectContaining({
          event: 'CREATE',
          status: 'PENDING',
          attempts: 0,
          version: 1,
        }),
      );

      const payload = outboxCall.payload as Record<string, unknown>;
      expect(payload).toEqual(
        expect.objectContaining({
          keyId: result.keyId,
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
        }),
      );
      expect(payload.secretHash).toBe(
        createHmac('sha256', PEPPER).update(result.secret).digest('hex'),
      );
    });
    it('creates exactly one audit log with the correct actor and metadata', async () => {
      const result = await service.createKey(
        ORG_ID,
        USER_ID,
        PROJECT_ID,
        ENVIRONMENT_ID,
      );

      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );

      const auditData = getCallData(context.transactionClient.auditLog.create);

      expect(auditData).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          actorLabel: `sdk-key-service:${USER_ID}`,
          action: 'SDK_KEY_CREATE',
          targetType: 'SDK_KEY',
          targetId: expect.any(String),
          metadata: expect.objectContaining({
            keyId: result.keyId,
            version: 1,
            projectId: PROJECT_ID,
            environmentId: ENVIRONMENT_ID,
            expiresAt: null,
          }),
        }),
      );

      const metadata = auditData.metadata as Record<string, unknown>;

      expect(metadata).not.toHaveProperty('secret');
      expect(metadata).not.toHaveProperty('secretHash');
      expect(JSON.stringify(metadata)).not.toContain(result.secret);
    });

    it('includes the expiration date in CREATE audit metadata', async () => {
      const expiresAt = new Date('2027-11-30T12:00:00.000Z');

      await service.createKey(
        ORG_ID,
        USER_ID,
        PROJECT_ID,
        ENVIRONMENT_ID,
        expiresAt,
      );

      const auditData = getCallData(context.transactionClient.auditLog.create);

      const metadata = auditData.metadata as Record<string, unknown>;

      expect(metadata.expiresAt).toBe(expiresAt.toISOString());
    });

    it('propagates audit log failures during key creation', async () => {
      context.transactionClient.auditLog.create.mockRejectedValueOnce(
        new Error('Audit database unavailable'),
      );

      await expect(service.createKey(ORG_ID, USER_ID)).rejects.toThrow(
        'Audit database unavailable',
      );

      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(1);
      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        1,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(1);
      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );
    });
    it('creates a project-scoped key when a project is provided without an environment', async () => {
      const result = await service.createKey(ORG_ID, USER_ID, PROJECT_ID);

      expect(result.keyId).toMatch(/^sk_[0-9a-f]{32}$/);
      const call = getCallData(context.transactionClient.sdkKey.create);
      expect(call).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
        }),
      );
      expect(call.environmentId ?? null).toBeNull();
    });

    it('creates an environment-scoped key with its parent project', async () => {
      const result = await service.createKey(
        ORG_ID,
        USER_ID,
        PROJECT_ID,
        ENVIRONMENT_ID,
      );

      expect(result.keyId).toMatch(/^sk_[0-9a-f]{32}$/);
      const call = getCallData(context.transactionClient.sdkKey.create);
      expect(call).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
        }),
      );
    });

    it('keeps the durable outbox event when the immediate Redis write fails', async () => {
      context.redisClient.hset.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      const result = await service.createKey(ORG_ID, USER_ID);

      expect(result.keyId).toMatch(/^sk_[0-9a-f]{32}$/);
      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        1,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(1);
    });
  });

  describe('listKeys', () => {
    it('returns keys belonging to organizations where the user is a member', async () => {
      context.prismaMock.sdkKey.findMany.mockResolvedValueOnce([
        makeKey({ keyId: 'sk_org', projectId: null, environmentId: null }),
      ]);

      const result = await service.listKeys(USER_ID, ORG_ID);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(
        expect.objectContaining({
          keyId: 'sk_org',
          scope: 'organization',
          isActive: true,
        }),
      );
      expect(context.prismaMock.membership.findMany.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          where: { userId: USER_ID },
        }),
      );
      expect(context.prismaMock.sdkKey.findMany.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: { in: [ORG_ID] },
          }),
        }),
      );
    });

    it('returns an empty list when the user has no organization memberships', async () => {
      context.prismaMock.membership.findMany.mockResolvedValueOnce([]);
      context.prismaMock.sdkKey.findMany.mockResolvedValueOnce([]);

      const result = await service.listKeys(USER_ID, ORG_ID);

      expect(result).toEqual([]);
      expect(context.prismaMock.sdkKey.findMany.mock.calls).toHaveLength(1);
    });

    it('filters out organizations outside the user membership set at the database query', async () => {
      context.prismaMock.sdkKey.findMany.mockResolvedValueOnce([]);

      const result = await service.listKeys(USER_ID, ORG_ID);

      expect(result).toEqual([]);
      expect(context.prismaMock.sdkKey.findMany.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: { in: [ORG_ID] },
          }),
        }),
      );
    });

    it('applies the requested project and environment filters', async () => {
      context.prismaMock.sdkKey.findMany.mockResolvedValueOnce([
        makeKey({
          keyId: 'sk_environment',
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
        }),
      ]);

      const result = await service.listKeys(
        USER_ID,
        ORG_ID,
        PROJECT_ID,
        ENVIRONMENT_ID,
      );

      expect(context.prismaMock.sdkKey.findMany.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          where: expect.objectContaining({
            projectId: PROJECT_ID,
            environmentId: ENVIRONMENT_ID,
          }),
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]?.projectId).toBe(PROJECT_ID);
      expect(result[0]?.environmentId).toBe(ENVIRONMENT_ID);
    });
  });

  describe('rotateKey', () => {
    beforeEach(() => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValue(
        makeKey({
          id: 'old-internal-id',
          keyId: 'sk_old',
          version: 1,
        }),
      );
    });
    it('creates exactly one audit log for the complete rotation', async () => {
      const result = await service.rotateKey('sk_old', USER_ID);

      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );

      const auditData = getCallData(context.transactionClient.auditLog.create);

      expect(auditData).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          actorLabel: `sdk-key-service:${USER_ID}`,
          action: 'SDK_KEY_ROTATE',
          targetType: 'SDK_KEY',
          targetId: expect.any(String),
          metadata: expect.objectContaining({
            oldKeyId: 'sk_old',
            oldVersion: 1,
            newKeyId: result.newKeyId,
            newVersion: 2,
            projectId: null,
            environmentId: null,
            expiresAt: null,
          }),
        }),
      );

      const metadata = auditData.metadata as Record<string, unknown>;

      expect(metadata).not.toHaveProperty('secret');
      expect(metadata).not.toHaveProperty('secretHash');
      expect(metadata).not.toHaveProperty('newSecret');
      expect(metadata).not.toHaveProperty('newSecretHash');
      expect(JSON.stringify(metadata)).not.toContain(result.newSecret);
    });

    it('does not create an audit log when rotation compare-and-swap fails', async () => {
      context.transactionClient.sdkKey.updateMany.mockResolvedValueOnce({
        count: 0,
      });

      await expect(service.rotateKey('sk_old', USER_ID)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        0,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(0);
      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        0,
      );
    });

    it('propagates audit log failures during rotation', async () => {
      context.transactionClient.auditLog.create.mockRejectedValueOnce(
        new Error('Audit database unavailable'),
      );

      await expect(service.rotateKey('sk_old', USER_ID)).rejects.toThrow(
        'Audit database unavailable',
      );

      expect(
        context.transactionClient.sdkKey.updateMany.mock.calls,
      ).toHaveLength(1);
      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        1,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(2);
      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );
    });
    it('creates a replacement key with a new keyId, secret, and incremented version', async () => {
      const result = await service.rotateKey('sk_old', USER_ID);

      expect(result.newKeyId).toMatch(/^sk_[0-9a-f]{32}$/);
      expect(result.newSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.newVersion).toBe(2);
      expect(
        context.transactionClient.sdkKey.updateMany.mock.calls,
      ).toHaveLength(1);
      expect(context.transactionClient.sdkKey.create.mock.calls).toHaveLength(
        1,
      );
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(2);

      const updateCall =
        context.transactionClient.sdkKey.updateMany.mock.calls[0];
      expect(updateCall?.[0]).toEqual({
        where: {
          id: 'old-internal-id',
          version: 1,
          revokedAt: null,
        },
        data: {
          revokedAt: expect.any(Date),
        },
      });

      const createCall = getCallData(context.transactionClient.sdkKey.create);
      expect(createCall).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          projectId: null,
          environmentId: null,
          createdByUserId: USER_ID,
          version: 2,
        }),
      );
    });

    it('creates REVOKE and ACTIVATE outbox events for the rotation', async () => {
      await service.rotateKey('sk_old', USER_ID);

      expect(
        context.transactionClient.sdkKeyOutbox.create,
      ).toHaveBeenCalledTimes(2);

      const events =
        context.transactionClient.sdkKeyOutbox.create.mock.calls.map(
          ([call]) => ({
            event: call.data.event,
            payload: call.data.payload as Record<string, unknown>,
          }),
        );

      expect(events[0]?.event).toBe('REVOKE');
      expect(events[0]?.payload).toEqual(
        expect.objectContaining({
          keyId: 'sk_old',
          organizationId: ORG_ID,
          version: 1,
        }),
      );

      expect(events[1]?.event).toBe('ACTIVATE');
      expect(events[1]?.payload).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          newVersion: 2,
        }),
      );

      expect(events[1]?.payload.newKeyId).toMatch(/^sk_[0-9a-f]{32}$/);
      expect(events[1]?.payload.newSecretHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('throws NotFoundException when the key does not exist', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.rotateKey('sk_missing', USER_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(0);
    });

    it('rejects rotation of an already revoked key', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({ revokedAt: new Date() }),
      );

      await expect(
        service.rotateKey('sk_revoked', USER_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(0);
    });
  });

  describe('revokeKey', () => {
    it('revokes the key in the transaction and creates a pending outbox event', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({
          id: 'internal-to-revoke',
          keyId: 'sk_revoke',
        }),
      );

      const result = await service.revokeKey('sk_revoke', USER_ID);

      expect(result).toEqual({ success: true });
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(1);
      expect(
        context.transactionClient.sdkKey.updateMany.mock.calls,
      ).toHaveLength(1);
      expect(
        context.transactionClient.sdkKey.updateMany.mock.calls[0]?.[0],
      ).toEqual({
        where: {
          id: 'internal-to-revoke',
          version: 1,
          revokedAt: null,
        },
        data: {
          revokedAt: expect.any(Date),
        },
      });
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls[0]?.[0],
      ).toEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            event: 'REVOKE',
            status: 'PENDING',
          }),
        }),
      );
    });
    it('creates exactly one audit log for a successful revocation', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({
          id: 'internal-to-revoke',
          keyId: 'sk_revoke',
          createdByUserId: 'original-creator',
        }),
      );

      const result = await service.revokeKey('sk_revoke', USER_ID);

      expect(result).toEqual({ success: true });

      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );

      const auditData = getCallData(context.transactionClient.auditLog.create);

      expect(auditData).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          actorLabel: `sdk-key-service:${USER_ID}`,
          action: 'SDK_KEY_REVOKE',
          targetType: 'SDK_KEY',
          targetId: 'internal-to-revoke',
          metadata: expect.objectContaining({
            keyId: 'sk_revoke',
            version: 1,
            projectId: null,
            environmentId: null,
            revokedAt: expect.any(String),
          }),
        }),
      );

      expect(auditData.actorUserId).not.toBe('original-creator');

      const metadata = auditData.metadata as Record<string, unknown>;

      expect(metadata).not.toHaveProperty('secret');
      expect(metadata).not.toHaveProperty('secretHash');
    });

    it('does not create an audit log when revoke compare-and-swap fails', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({ id: 'internal-to-revoke', keyId: 'sk_revoke' }),
      );

      context.transactionClient.sdkKey.updateMany.mockResolvedValueOnce({
        count: 0,
      });

      await expect(service.revokeKey('sk_revoke', USER_ID)).resolves.toEqual({
        success: false,
      });

      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(0);
      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        0,
      );
    });

    it('propagates audit log failures during revocation', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({ id: 'internal-to-revoke', keyId: 'sk_revoke' }),
      );

      context.transactionClient.auditLog.create.mockRejectedValueOnce(
        new Error('Audit database unavailable'),
      );

      await expect(service.revokeKey('sk_revoke', USER_ID)).rejects.toThrow(
        'Audit database unavailable',
      );

      expect(
        context.transactionClient.sdkKey.updateMany.mock.calls,
      ).toHaveLength(1);
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(1);
      expect(context.transactionClient.auditLog.create.mock.calls).toHaveLength(
        1,
      );
    });
    it('returns success false when the key is already revoked', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({ revokedAt: new Date() }),
      );

      await expect(
        service.revokeKey('sk_already_revoked', USER_ID),
      ).resolves.toEqual({
        success: false,
      });
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(0);
      expect(context.redisClient.sadd.mock.calls).toHaveLength(0);
    });

    it('returns success false when the key does not exist', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(null);

      await expect(service.revokeKey('sk_missing', USER_ID)).resolves.toEqual({
        success: false,
      });
      expect(context.prismaMock.$transaction.mock.calls).toHaveLength(0);
    });

    it('keeps the revoke outbox event if the immediate Redis update fails', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({ keyId: 'sk_redis_failure' }),
      );
      context.redisClient.sadd.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      const result = await service.revokeKey('sk_redis_failure', USER_ID);

      expect(result).toEqual({ success: true });
      expect(
        context.transactionClient.sdkKeyOutbox.create.mock.calls,
      ).toHaveLength(1);
    });
  });

  describe('getKey', () => {
    it('returns key metadata without exposing the secret hash', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({
          keyId: 'sk_metadata',
          secretHash: 'sensitive-hash-value',
        }),
      );

      const result = await service.getKey('sk_metadata');

      expect(result).toEqual(
        expect.objectContaining({
          keyId: 'sk_metadata',
          scope: 'organization',
          isActive: true,
        }),
      );
      expect(result).not.toHaveProperty('secretHash');
      expect(result).not.toHaveProperty('secret');
    });

    it('identifies an environment-scoped key in key details', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(
        makeKey({
          projectId: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
        }),
      );

      const result = await service.getKey('sk_environment');

      expect(result.scope).toBe('environment');
    });

    it('throws NotFoundException when the key does not exist', async () => {
      context.prismaMock.sdkKey.findUnique.mockResolvedValueOnce(null);

      await expect(service.getKey('sk_missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
