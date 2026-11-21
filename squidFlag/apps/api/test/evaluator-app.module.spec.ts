import { describe, expect, it } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../src/platform/config/env.schema';
import { EvaluatorAppModule } from '../src/evaluator-app.module';

describe('EvaluatorAppModule', () => {
  it('boots without registering Prisma dependencies', async () => {
    const config = parseEnv({
      APP_ROLE: 'evaluator',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      REDIS_URL: 'redis://localhost:6379',
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_BUCKET: 'squidflag-test',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
    });
    expect(config.DATABASE_URL).toBeUndefined();
    const moduleRef = await Test.createTestingModule({
      imports: [EvaluatorAppModule.register(config)],
    }).compile();
    await moduleRef.close();
  });
  it('rejects evaluator with DATABASE_URL at parse time', () => {
    expect(() =>
      parseEnv({
        APP_ROLE: 'evaluator',
        SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
        REDIS_URL: 'redis://localhost:6379',
        DATABASE_URL: 'postgresql://user:password@localhost:5432/squidflag',
      }),
    ).toThrow('Evaluator must not have DATABASE_URL set');
  });
});
