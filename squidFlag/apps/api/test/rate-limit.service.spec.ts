import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import type Redis from 'ioredis';
import { type AppEnv } from 'src/platform/config/env.schema';
import { RateLimitService } from 'src/platform/rate-limit/rate-limit.service';
import { type RedisService } from 'src/platform/redis/redis.service';

const RATE_LIMIT = 3;
const WINDOW_SECONDS = 60;

const mockEnv = {
  EVALUATOR_RATE_LIMIT_PER_MIN: RATE_LIMIT,
  EVALUATOR_RATE_LIMIT_WINDOW_S: WINDOW_SECONDS,
} as AppEnv;

function makeService(options?: {
  redisStatus?: string;
  evalResult?: unknown;
  evalError?: Error;
}) {
  const evalMock =
    jest.fn<(...args: [string, number, ...string[]]) => Promise<unknown>>();

  if (options?.evalError) {
    evalMock.mockRejectedValue(options.evalError);
  } else if (options && 'evalResult' in options) {
    evalMock.mockResolvedValue(options.evalResult);
  } else {
    evalMock.mockResolvedValue([1, 60]);
  }

  const redisClient = {
    status: options?.redisStatus ?? 'ready',
    eval: evalMock,
  } as unknown as Redis;

  const redisService = {
    getClient: () => redisClient,
  } as unknown as RedisService;

  const service = new RateLimitService(redisService, mockEnv);

  return { service, evalMock };
}

describe('RateLimitService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('rate limit evaluation', () => {
    it('allows the first request', async () => {
      const { service } = makeService({
        evalResult: [1, 60],
      });

      const result = await service.checkRateLimit('sk_test123');

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(2);
      expect(result.resetAt).toBeGreaterThan(0);
    });

    it('allows requests below the configured limit', async () => {
      const { service } = makeService({
        evalResult: [2, 45],
      });

      const result = await service.checkRateLimit('sk_test123');

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(1);
    });

    it('rejects requests exceeding the configured limit', async () => {
      const { service } = makeService({
        evalResult: [4, 30],
      });

      const result = await service.checkRateLimit('sk_test123');

      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
    });

    it('uses a separate Redis key for each SDK key ID', async () => {
      const { service, evalMock } = makeService();

      await service.checkRateLimit('sk_first');
      await service.checkRateLimit('sk_second');

      expect(evalMock).toHaveBeenNthCalledWith(
        1,
        expect.any(String),
        1,
        'rate-limit:sdk-key:sk_first',
        WINDOW_SECONDS.toString(),
      );

      expect(evalMock).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        1,
        'rate-limit:sdk-key:sk_second',
        WINDOW_SECONDS.toString(),
      );
    });

    it('returns the reset time as a Unix timestamp', async () => {
      const { service } = makeService({
        evalResult: [1, 60],
      });

      const before = Math.floor(Date.now() / 1000);
      const result = await service.checkRateLimit('sk_test123');
      const after = Math.floor(Date.now() / 1000);

      expect(result.resetAt).toBeGreaterThanOrEqual(before + 60);
      expect(result.resetAt).toBeLessThanOrEqual(after + 60);
    });
  });

  describe('Redis failures', () => {
    it('throws ServiceUnavailableException when Redis is not ready', async () => {
      const { service, evalMock } = makeService({
        redisStatus: 'connecting',
      });

      await expect(service.checkRateLimit('sk_test123')).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(evalMock).not.toHaveBeenCalled();
    });

    it('throws ServiceUnavailableException when Redis eval fails', async () => {
      const { service } = makeService({
        evalError: new Error('Redis connection failed'),
      });

      await expect(service.checkRateLimit('sk_test123')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it.each([
      null,
      undefined,
      [],
      [1],
      [1, -1],
      [1, -2],
      [0, 60],
      [-1, 60],
      ['invalid', 60],
      [1, 'invalid'],
      [1, 61],
      [1, 0],
    ])(
      'throws ServiceUnavailableException for invalid Redis result: %p',
      async (evalResult) => {
        const { service } = makeService({ evalResult });

        await expect(service.checkRateLimit('sk_test123')).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );
  });
});
