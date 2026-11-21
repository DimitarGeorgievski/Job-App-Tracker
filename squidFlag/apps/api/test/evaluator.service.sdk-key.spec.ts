import { createHmac } from 'node:crypto';
import { describe, it, expect, jest } from '@jest/globals';
import { EvaluatorService } from 'src/evaluator/evaluator.service';
import { type RedisService } from 'src/platform/redis/redis.service';
import { type R2Service } from 'src/platform/storage/r2/r2.service';
import { MetricsService } from 'src/platform/metrics/metrics.service';
import { type AppEnv } from 'src/platform/config/env.schema';

const ENV_ID = '01934f2a-7b3c-7abc-8def-0123456789ab';
const PROJECT_ID = '01934f2a-7b3c-7abc-8def-0123456789ac';
const SDK_KEY_ID = 'sk_test1234';
const VALID_SECRET = 'a'.repeat(64);
const INVALID_SECRET = 'b'.repeat(64);
const PEPPER = 'p'.repeat(32);
const REDIS_KEY = `sdk-key:${SDK_KEY_ID}`;

const mockEnv = {
  SDK_KEY_PEPPER: PEPPER,
} as AppEnv;

type KeyFields = {
  secretHash: string | null;
  projectId: string | null;
  environmentId: string | null;
};

function hashSecret(secret: string): string {
  return createHmac('sha256', PEPPER).update(secret).digest('hex');
}

function makeService(fields: KeyFields) {
  const hget = jest.fn((key: string, field: string): string | null => {
    if (key !== REDIS_KEY) {
      return null;
    }

    if (field === 'secretHash') {
      return fields.secretHash;
    }

    if (field === 'projectId') {
      return fields.projectId;
    }

    if (field === 'environmentId') {
      return fields.environmentId;
    }

    return null;
  });

  const redisClient = {
    status: 'ready' as const,
    hget,
  };
  const redisService = {
    getClient: () => redisClient,
  } as unknown as RedisService;

  const service = new EvaluatorService(
    redisService,
    {} as R2Service,
    new MetricsService(),
    mockEnv,
  );

  return { service, hget };
}

describe('EvaluatorService SDK key resolution', () => {
  describe('resolveSdkKey', () => {
    it('accepts a valid organization-scoped key', async () => {
      const { service } = makeService({
        secretHash: hashSecret(VALID_SECRET),
        projectId: null,
        environmentId: null,
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID),
      ).resolves.toBe(true);
    });

    it('accepts a valid environment-scoped key for its matching environment', async () => {
      const { service } = makeService({
        secretHash: hashSecret(VALID_SECRET),
        projectId: PROJECT_ID,
        environmentId: ENV_ID,
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID),
      ).resolves.toBe(true);
    });

    it('rejects a secret that does not match the stored hash', async () => {
      const { service } = makeService({
        secretHash: hashSecret(VALID_SECRET),
        projectId: null,
        environmentId: null,
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, INVALID_SECRET, ENV_ID),
      ).resolves.toBe(false);
    });

    it('rejects a key that does not exist in Redis', async () => {
      const { service } = makeService({
        secretHash: null,
        projectId: null,
        environmentId: null,
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID),
      ).resolves.toBe(false);
    });

    it('rejects an environment-scoped key used with a different environment', async () => {
      const { service } = makeService({
        secretHash: hashSecret(VALID_SECRET),
        projectId: PROJECT_ID,
        environmentId: '01934f2a-7b3c-7abc-8def-0123456789ad',
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID),
      ).resolves.toBe(false);
    });

    it('rejects a malformed stored hash instead of comparing unequal-length buffers', async () => {
      const { service } = makeService({
        secretHash: 'not-a-valid-sha256-hash',
        projectId: null,
        environmentId: null,
      });

      await expect(
        service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID),
      ).resolves.toBe(false);
    });

    it('reads SDK key data from the Redis hash for the requested keyId', async () => {
      const { service, hget } = makeService({
        secretHash: hashSecret(VALID_SECRET),
        projectId: null,
        environmentId: null,
      });

      await service.resolveSdkKey(SDK_KEY_ID, VALID_SECRET, ENV_ID);

      expect(hget).toHaveBeenCalledWith(REDIS_KEY, 'secretHash');
      expect(hget).toHaveBeenCalledWith(REDIS_KEY, 'projectId');
      expect(hget).toHaveBeenCalledWith(REDIS_KEY, 'environmentId');
    });
  });
});
