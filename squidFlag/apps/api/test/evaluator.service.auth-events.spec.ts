import { createHmac } from 'node:crypto';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EvaluatorService } from 'src/evaluator/evaluator.service';
import { type RateLimitService } from 'src/platform/rate-limit/rate-limit.service';
import { SdkAuthenticationReason } from 'src/evaluator/evaluator-auth-event';
import { type RedisService } from 'src/platform/redis/redis.service';
import { type R2Service } from 'src/platform/storage/r2/r2.service';
import { type MetricsService } from 'src/platform/metrics/metrics.service';
import { type AppEnv } from 'src/platform/config/env.schema';
import { type AuthEventPublisher } from 'src/evaluator/auth-event-publisher';

const ENV_ID = '01934f2a-7b3c-7abc-8def-0123456789ab';
const PROJECT_ID = '01934f2a-7b3c-7abc-8def-0123456789ac';
const ORGANIZATION_ID = 'org-1234';
const SDK_KEY_ID = 'sk_test1234';
const VALID_SECRET = 'a'.repeat(64);
const INVALID_SECRET = 'b'.repeat(64);
const PEPPER = 'p'.repeat(32);
const REDIS_KEY = `sdk-key:${SDK_KEY_ID}`;

const mockEnv = {
  SDK_KEY_PEPPER: PEPPER,
  EVALUATOR_RATE_LIMIT_PER_MIN: 100,
} as AppEnv;

type KeyFields = {
  secretHash: string | null;
  projectId: string | null;
  environmentId: string | null;
  organizationId: string | null;
  expiresAt?: string | null;
  version?: string | null;
};

function hashSecret(secret: string): string {
  return createHmac('sha256', PEPPER).update(secret).digest('hex');
}

function makeService(
  fields: KeyFields,
  options?: {
    reconciliationComplete?: string | null;
    revoked?: number;
    redisStatus?: 'ready' | 'connecting';
    environmentOwnership?: {
      organizationId: string;
      projectId: string;
    } | null;
  },
) {
  const hget = jest.fn((key: string, field: string): string | null => {
    if (key !== REDIS_KEY) return null;
    if (field === 'secretHash') return fields.secretHash;
    if (field === 'projectId') return fields.projectId;
    if (field === 'environmentId') return fields.environmentId;
    if (field === 'organizationId') return fields.organizationId ?? '';
    if (field === 'expiresAt') return fields.expiresAt ?? null;
    if (field === 'version') return fields.version ?? null;
    return null;
  });

  const redisClient = {
    status: options?.redisStatus ?? 'ready',
    hget,
    get: jest
      .fn<() => Promise<string | null>>()
      .mockResolvedValue(options?.reconciliationComplete ?? '1'),
    sismember: jest
      .fn<(key: string, member: string) => Promise<number>>()
      .mockResolvedValue(options?.revoked ?? 0),
    hgetall: jest.fn((key: string) => {
      if (key !== `env-ownership:${ENV_ID}`) return {};
      if (options?.environmentOwnership === null) return {};
      return (
        options?.environmentOwnership ?? {
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
        }
      );
    }),
  };

  const redisService = {
    getClient: () => redisClient,
  } as unknown as RedisService;

  const authEventPublisher = {
    publish: jest.fn(),
  } as unknown as AuthEventPublisher;

  const rateLimitService = {
    checkRateLimit: jest.fn().mockImplementationOnce(() => ({
      allowed: true,
      remaining: 99,
      resetAt: 1730000000,
    })),
  } as unknown as RateLimitService;

  const service = new EvaluatorService(
    redisService,
    {} as R2Service,
    {} as MetricsService,
    mockEnv,
    authEventPublisher,
    rateLimitService,
  );

  const eventSpy = jest.spyOn(
    service as unknown as {
      generateAuthEventSafely: (
        keyId: string | null,
        organizationId: string | null,
        success: boolean,
        reason: SdkAuthenticationReason | null,
      ) => void;
    },
    'generateAuthEventSafely',
  );

  return { service, hget, redisClient, eventSpy };
}

function validOrganizationScopedKey(): KeyFields {
  return {
    secretHash: hashSecret(VALID_SECRET),
    projectId: null,
    environmentId: null,
    organizationId: ORGANIZATION_ID,
    version: '1',
  };
}

describe('EvaluatorService SDK authentication events', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('successful authentication', () => {
    it('generates one success event with the validated key and organization IDs', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());
      const expectedResult = {} as never;
      const evaluateSpy = jest
        .spyOn(service, 'evaluate')
        .mockResolvedValue(expectedResult);

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).resolves.toEqual({
        evaluationResult: expectedResult,
        rateLimitInfo: {
          limit: 100,
          remaining: 99,
          resetAt: 1730000000,
        },
      });

      expect(eventSpy).toHaveBeenCalledTimes(1);
      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        ORGANIZATION_ID,
        true,
        null,
      );
      expect(evaluateSpy).toHaveBeenCalledTimes(1);
    });

    it('generates the success event before flag evaluation starts', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());
      const evaluateSpy = jest
        .spyOn(service, 'evaluate')
        .mockResolvedValue({} as never);

      await service.evaluateAuthenticated(
        'feature-a',
        {},
        ENV_ID,
        `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
      );

      expect(eventSpy.mock.invocationCallOrder[0]).toBeLessThan(
        evaluateSpy.mock.invocationCallOrder[0]!,
      );
    });

    it('uses organization ID from validated Redis metadata, not evaluation context', async () => {
      const validatedOrganizationId = 'validated-org-from-redis';

      const { service, eventSpy } = makeService(
        {
          ...validOrganizationScopedKey(),
          organizationId: validatedOrganizationId,
        },
        {
          environmentOwnership: {
            organizationId: validatedOrganizationId,
            projectId: PROJECT_ID,
          },
        },
      );

      jest.spyOn(service, 'evaluate').mockResolvedValue({} as never);

      await service.evaluateAuthenticated(
        'feature-a',
        { organizationId: 'untrusted-context-value' },
        ENV_ID,
        `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
      );

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        validatedOrganizationId,
        true,
        null,
      );
    });
  });

  describe('failed authentication', () => {
    it('generates INVALID_FORMAT for a malformed authorization header', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());
      const evaluateSpy = jest.spyOn(service, 'evaluate');

      await expect(
        service.evaluateAuthenticated('feature-a', {}, ENV_ID, 'Bearer token'),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledTimes(1);
      expect(eventSpy).toHaveBeenCalledWith(
        null,
        null,
        false,
        SdkAuthenticationReason.INVALID_FORMAT,
      );
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('generates KEY_NOT_FOUND when the key is absent from Redis', async () => {
      const { service, eventSpy } = makeService({
        ...validOrganizationScopedKey(),
        secretHash: null,
      });
      const evaluateSpy = jest.spyOn(service, 'evaluate');

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.KEY_NOT_FOUND,
      );
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('generates INVALID_SECRET when the supplied secret does not match', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${INVALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.INVALID_SECRET,
      );
    });

    it('generates KEY_REVOKED for a revoked key', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey(), {
        revoked: 1,
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.KEY_REVOKED,
      );
    });

    it('generates KEY_EXPIRED for an expired key', async () => {
      const { service, eventSpy } = makeService({
        ...validOrganizationScopedKey(),
        expiresAt: '2020-01-01T12:00:00.000Z',
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.KEY_EXPIRED,
      );
    });

    it('generates INVALID_METADATA for a malformed stored secret hash', async () => {
      const { service, eventSpy } = makeService({
        ...validOrganizationScopedKey(),
        secretHash: 'not-a-valid-sha256-hash',
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow();

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.INVALID_METADATA,
      );
    });

    it('generates AUTHENTICATION_UNAVAILABLE when Redis is not ready', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey(), {
        redisStatus: 'connecting',
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
      );
    });

    it('generates AUTHENTICATION_UNAVAILABLE while Redis reconciliation is incomplete', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey(), {
        reconciliationComplete: '0',
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
      );
    });

    it('generates INVALID_METADATA for incomplete scope metadata', async () => {
      const { service, eventSpy } = makeService({
        ...validOrganizationScopedKey(),
        projectId: null,
        environmentId: ENV_ID,
      });

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        null,
        false,
        SdkAuthenticationReason.INVALID_METADATA,
      );
    });

    it('generates exactly one failure event for one authentication attempt', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${INVALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(eventSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('authentication and evaluation isolation', () => {
    it('does not generate a second authentication event when flag evaluation fails', async () => {
      const { service, eventSpy } = makeService(validOrganizationScopedKey());
      const evaluationError = new Error('Snapshot retrieval failed');

      jest.spyOn(service, 'evaluate').mockRejectedValue(evaluationError);

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${VALID_SECRET}`,
        ),
      ).rejects.toBe(evaluationError);

      expect(eventSpy).toHaveBeenCalledTimes(1);
      expect(eventSpy).toHaveBeenCalledWith(
        SDK_KEY_ID,
        ORGANIZATION_ID,
        true,
        null,
      );
    });

    it('does not evaluate flags after authentication fails', async () => {
      const { service } = makeService(validOrganizationScopedKey());
      const evaluateSpy = jest.spyOn(service, 'evaluate');

      await expect(
        service.evaluateAuthenticated(
          'feature-a',
          {},
          ENV_ID,
          `SdkKey ${SDK_KEY_ID}:${INVALID_SECRET}`,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(evaluateSpy).not.toHaveBeenCalled();
    });
  });
});
