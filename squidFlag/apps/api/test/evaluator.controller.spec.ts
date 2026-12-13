import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../src/platform/config/env.schema';
import { EvaluatorAppModule } from '../src/evaluator-app.module';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  type EvaluationContext,
  evaluationResultSchema,
} from '@squidflag/contracts';
import { EvaluatorService } from 'src/evaluator/evaluator.service';
import { RedisService } from 'src/platform/redis/redis.service';
import { UnauthorizedException } from '@nestjs/common';

describe('EvaluatorController', () => {
  let app: NestFastifyApplication;
  const evaluatorService = {
    evaluate: jest.fn(
      (flagKey: string, context: EvaluationContext, _envId: string) => {
        if (flagKey === 'feature-a' && context.country === 'US') {
          return {
            value: true,
            reason: 'rule-match' as const,
            ruleId: 'rule-1',
          };
        }
        if (flagKey === 'feature-a' && context.country === 'UK') {
          return {
            value: false,
            reason: 'rule-match' as const,
            ruleId: 'rule-1',
          };
        }
        return {
          value: false,
          reason: 'default-value' as const,
        };
      },
    ),
    evaluateAuthenticated: jest.fn(
      (
        flagKey: string,
        context: EvaluationContext,
        envId: string,
        authorization: string | undefined,
      ) => {
        if (!authorization || !authorization.startsWith('SdkKey ')) {
          throw new UnauthorizedException(
            'Missing or malformed SDK key authorization header',
          );
        }
        const credentials = authorization.replace('SdkKey ', '');
        const colonIndex = credentials.indexOf(':');
        if (colonIndex < 1 || colonIndex === credentials.length - 1) {
          throw new UnauthorizedException(
            'Missing or malformed SDK key credentials',
          );
        }
        const keyId = credentials.slice(0, colonIndex);
        const secret = credentials.slice(colonIndex + 1);
        if (!keyId || !secret) {
          throw new UnauthorizedException('Missing SDK key ID or secret');
        }
        if (keyId === 'sk_test1234' && secret === 'secret1234') {
          return {
            evaluationResult: evaluatorService.evaluate(
              flagKey,
              context,
              envId,
            ),
            rateLimitInfo: {
              limit: 100,
              remaining: 99,
              resetAt: 1730000000,
            },
          };
        }
        throw new UnauthorizedException('Invalid or unauthorized SDK key');
      },
    ),
  };
  beforeEach(async () => {
    const config = parseEnv({
      NODE_ENV: 'test',
      APP_ROLE: 'evaluator',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      REDIS_URL: 'redis://localhost:6379',
      EVALUATOR_RATE_LIMIT_PER_MIN: 100,
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_BUCKET: 'squidflag-test',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [EvaluatorAppModule.register(config)],
    })
      .overrideProvider(EvaluatorService)
      .useValue(evaluatorService)
      .overrideProvider(RedisService)
      .useValue({
        isHealthy: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
        getClient: jest.fn(),
      })
      .compile();
    jest.clearAllMocks();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('should handle POST /v1/evaluate with valid body and envId', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/v1/evaluate?envId=env-001',
      body: { flagKey: 'feature-a', context: { country: 'US' } },
      headers: { authorization: 'SdkKey sk_test1234:secret1234' },
    });
    expect(result.statusCode).toBe(200);
    expect(result.headers['x-ratelimit-limit']).toBe('100');
    expect(result.headers['x-ratelimit-remaining']).toBe('99');
    expect(result.headers['x-ratelimit-reset']).toBe('1730000000');
    expect(result.headers['retry-after']).toBeUndefined();
    expect(result.body).toBeDefined();
    const body = evaluationResultSchema.parse(JSON.parse(result.body));
    expect(body.value).toBe(true);
    expect(body.reason).toBe('rule-match');
    expect(evaluatorService.evaluate).toHaveBeenCalledWith(
      'feature-a',
      { country: 'US' },
      'env-001',
    );
  });

  it('should validate request body missing flagKey', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/v1/evaluate?envId=env-001',
      body: { context: { country: 'US' } },
    });

    expect(result.statusCode).toBe(400);
  });

  it('should pass through evaluator service results', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/v1/evaluate?envId=env-001',
      body: { flagKey: 'feature-a', context: { country: 'UK' } },
      headers: { authorization: 'SdkKey sk_test1234:secret1234' },
    });

    expect(result.statusCode).toBe(200);
    const body = evaluationResultSchema.parse(JSON.parse(result.body));
    expect(body.reason).toBe('rule-match');
    expect(body.value).toBe(false);
  });
});
