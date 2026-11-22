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
import { e2eConfig } from './test-config';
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

describe('EvaluatorController', () => {
  let app: NestFastifyApplication;
  const evaluatorService = {
    evaluate: jest.fn((flagKey: string, context: EvaluationContext) => {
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
    }),
  };
  beforeEach(async () => {
    const config = parseEnv({
      ...e2eConfig,
      NODE_ENV: 'test',
      APP_ROLE: 'evaluator',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      REDIS_URL: 'redis://localhost:6379',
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
    await app.close();
  });

  it('should handle POST /v1/evaluate with valid body and envId', async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/v1/evaluate?envId=env-001',
      body: { flagKey: 'feature-a', context: { country: 'US' } },
    });
    expect(result.statusCode).toBe(200);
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
    });

    expect(result.statusCode).toBe(200);
    const body = evaluationResultSchema.parse(JSON.parse(result.body));
    expect(body.reason).toBe('rule-match');
    expect(body.value).toBe(false);
  });
});
