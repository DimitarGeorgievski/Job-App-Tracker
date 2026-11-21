import { describe, expect, it, jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { parseEnv } from '../config/env.schema';
import { AppModule } from '../../app.module';
import { EvaluatorAppModule } from '../../evaluator-app.module';
import { PrismaModule } from './prisma.module';
import { PrismaService } from './prisma.service';

jest.mock('./prisma.service', () => ({
  PrismaService: jest.fn(),
}));
describe('PrismaModule', () => {
  it('should not register PrismaService in evaluator mode', async () => {
    const config = parseEnv({
      APP_ROLE: 'evaluator',
      REDIS_URL: 'redis://localhost:6379',
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_BUCKET: 'squidflag-test',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.register(config)],
    }).compile();
    expect(PrismaService).not.toHaveBeenCalled();
    expect(() => moduleRef.get(PrismaService, { strict: false })).toThrow();
    await moduleRef.close();
  });
  it('should not instantiate PrismaService through AppModule in evaluator mode', async () => {
    const config = parseEnv({
      APP_ROLE: 'evaluator',
      REDIS_URL: 'redis://localhost:6379',
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_BUCKET: 'squidflag-test',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(config)],
    }).compile();
    expect(PrismaService).not.toHaveBeenCalled();
    expect(() => moduleRef.get(PrismaService, { strict: false })).toThrow();
    await moduleRef.close();
  });
  it('should not import PrismaModule in EvaluatorAppModule', async () => {
    const config = parseEnv({
      APP_ROLE: 'evaluator',
      REDIS_URL: 'redis://localhost:6379',
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      R2_BUCKET: 'squidflag-test',
      SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [EvaluatorAppModule.register(config)],
    }).compile();
    expect(() => moduleRef.get(PrismaService, { strict: false })).toThrow();
    expect(() => moduleRef.get(PrismaModule, { strict: false })).toThrow();
    await moduleRef.close();
  });
  it('rejects evaluator with DATABASE_URL at parse time', () => {
    expect(() =>
      parseEnv({
        APP_ROLE: 'evaluator',
        REDIS_URL: 'redis://localhost:6379',
        SDK_KEY_PEPPER: 'test-sdk-key-pepper-that-is-at-least-32-chars',
        DATABASE_URL: 'postgresql://user:password@localhost:5432/squidflag',
      }),
    ).toThrow('Evaluator must not have DATABASE_URL set');
  });
});
