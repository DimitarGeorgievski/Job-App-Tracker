import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import Redis from 'ioredis';
import { buildTestApp } from './helpers/build-test-app';
import { e2eConfig } from './test-config';

const DLQ_STREAM_NAME = 'sdk-key-auth-events-dlq';
const DLQ_INDEX_NAME = 'sdk-key-auth-events-dlq-ids';
const PLATFORM_OPERATOR_TOKEN = 'test-platform-operator-token-123456789';

describe('AuthEventDlqController (e2e)', () => {
  let app: NestFastifyApplication;
  let redis: Redis;

  beforeAll(async () => {
    const redisUrl = e2eConfig.REDIS_URL;

    if (!redisUrl) {
      throw new Error('E2E_REDIS_URL is required');
    }

    redis = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
    });

    await redis.connect();

    await redis.del(DLQ_STREAM_NAME, DLQ_INDEX_NAME);

    app = await buildTestApp({ role: 'all' });

    const originalFields = JSON.stringify([
      'event',
      JSON.stringify({
        schemaVersion: 1,
        eventId: 'event-1',
        keyId: 'key-1',
        organizationId: 'org-1',
        success: false,
        reason: 'INVALID_SECRET',
        createdAt: '2026-12-11T10:00:00.000Z',
      }),
    ]);

    await redis.xadd(
      DLQ_STREAM_NAME,
      '*',
      'source',
      'sdk-key-auth-events',
      'messageId',
      '1000-0',
      'eventId',
      'event-1',
      'quarantinedAt',
      '2026-12-11T10:01:00.000Z',
      'reason',
      'max retries exceeded',
      'originalFields',
      originalFields,
    );

    await redis.xadd(
      DLQ_STREAM_NAME,
      '*',
      'source',
      'sdk-key-auth-events',
      'messageId',
      '1001-0',
      'eventId',
      'event-2',
      'quarantinedAt',
      '2026-12-11T10:02:00.000Z',
      'reason',
      'invalid event',
      'originalFields',
      originalFields,
    );

    await redis.xadd(
      DLQ_STREAM_NAME,
      '*',
      'source',
      'sdk-key-auth-events',
      'messageId',
      '1002-0',
      'eventId',
      'event-3',
      'quarantinedAt',
      '2026-12-11T10:03:00.000Z',
      'reason',
      'max retries exceeded',
      'originalFields',
      originalFields,
    );
  });

  afterAll(async () => {
    await app?.close();

    if (redis) {
      await redis.del(DLQ_STREAM_NAME, DLQ_INDEX_NAME);
      await redis.quit();
    }
  });

  it('rejects requests without an Authorization header', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq',
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects an invalid Platform Operator token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq',
      headers: {
        authorization: 'Bearer invalid-token',
      },
    });

    expect(response.statusCode).toBe(401);
  });

  it('returns DLQ messages with a valid Platform Operator token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq',
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });

    expect(response.statusCode).toBe(200);

    const body = response.json<{
      messages: {
        messageId: string;
        source: string;
        eventId?: string;
        reason?: string;
      }[];
      nextCursor?: string;
    }>();

    expect(body.messages).toHaveLength(3);
    expect(body.messages[0]).toEqual(
      expect.objectContaining({
        source: 'sdk-key-auth-events',
        eventId: 'event-1',
        reason: 'max retries exceeded',
      }),
    );
    expect(body.nextCursor).toBeUndefined();
  });

  it('paginates DLQ messages using cursor and limit', async () => {
    const firstResponse = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq?limit=2',
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });

    expect(firstResponse.statusCode).toBe(200);

    const firstBody = firstResponse.json<{
      messages: { eventId?: string }[];
      nextCursor?: string;
    }>();

    expect(firstBody.messages).toHaveLength(2);
    expect(firstBody.messages[0]?.eventId).toBe('event-1');
    expect(firstBody.messages[1]?.eventId).toBe('event-2');
    expect(firstBody.nextCursor).toBeDefined();

    const secondResponse = await app.inject({
      method: 'GET',
      url: `/internal/ops/sdk-auth-events/dlq?cursor=${encodeURIComponent(
        firstBody.nextCursor ?? '',
      )}&limit=2`,
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });

    expect(secondResponse.statusCode).toBe(200);

    const secondBody = secondResponse.json<{
      messages: { eventId?: string }[];
      nextCursor?: string;
    }>();

    expect(secondBody.messages).toHaveLength(1);
    expect(secondBody.messages[0]?.eventId).toBe('event-3');
    expect(secondBody.nextCursor).toBeUndefined();
  });

  it('uses the default page size of 20', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq',
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });
    const body = response.json<{
      messages: unknown[];
    }>();
    expect(response.statusCode).toBe(200);

    expect(body.messages).toHaveLength(3);
  });

  it.each(['0', '101', '-1', 'abc', '1.5'])(
    'rejects invalid limit: %s',
    async (limit) => {
      const response = await app.inject({
        method: 'GET',
        url: `/internal/ops/sdk-auth-events/dlq?limit=${limit}`,
        headers: {
          authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
        },
      });

      expect(response.statusCode).toBe(400);
    },
  );

  it('rejects an invalid cursor', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq?cursor=invalid-cursor',
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });

    expect(response.statusCode).toBe(400);
  });

  it('does not modify DLQ records when inspecting them', async () => {
    const before = await redis.xrange(DLQ_STREAM_NAME, '-', '+');

    const response = await app.inject({
      method: 'GET',
      url: '/internal/ops/sdk-auth-events/dlq',
      headers: {
        authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
      },
    });

    expect(response.statusCode).toBe(200);

    const after = await redis.xrange(DLQ_STREAM_NAME, '-', '+');

    expect(after).toEqual(before);
  });

  it('does not expose the DLQ endpoint in evaluator mode', async () => {
    const evaluatorApp = await buildTestApp({
      role: 'evaluator',
      overrides: {
        DATABASE_URL: undefined,
        CORS_ORIGINS: undefined,
        R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
        R2_BUCKET: 'squidflag-test',
        R2_ACCESS_KEY_ID: 'test-access-key',
        R2_SECRET_ACCESS_KEY: 'test-secret-key',
      },
    });

    try {
      const response = await evaluatorApp.inject({
        method: 'GET',
        url: '/internal/ops/sdk-auth-events/dlq',
        headers: {
          authorization: `Bearer ${PLATFORM_OPERATOR_TOKEN}`,
        },
      });

      expect(response.statusCode).toBe(404);
    } finally {
      await evaluatorApp.close();
    }
  });
});
