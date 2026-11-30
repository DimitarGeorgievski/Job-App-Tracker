import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AuthEventPublisher } from 'src/evaluator/auth-event-publisher';
import type { AuthEvent } from 'src/evaluator/evaluator-auth-event';
import type { AppEnv } from 'src/platform/config/env.schema';

const REDIS_URL = 'redis://localhost:6380';

const mockEnv = {
  REDIS_URL,
  SDK_KEY_PEPPER: 'p'.repeat(32),
} as AppEnv;

const mockRedisClient = {
  xadd: jest.fn<(...args: string[]) => Promise<string>>(),
  connect: jest.fn<() => Promise<void>>(),
  disconnect: jest.fn<() => void>(),
  quit: jest.fn<() => Promise<string>>(),
  status: 'ready',
};

type RedisConstructorOptions = {
  lazyConnect?: boolean;
  enableOfflineQueue?: boolean;
  maxRetriesPerRequest?: number;
  commandTimeout?: number;
  retryStrategy?: (attempt: number) => number | null;
};

const mockRedisConstructor =
  jest.fn<
    (url: string, options: RedisConstructorOptions) => typeof mockRedisClient
  >();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn((...args: unknown[]) => {
    return mockRedisConstructor(
      args[0] as string,
      args[1] as RedisConstructorOptions,
    );
  }),
}));
const createEvent = (): AuthEvent => ({
  eventId: 'test-event-id',
  keyId: 'sk_0123456789abcdef0123456789abcdef',
  organizationId: 'org-1234',
  success: true,
  reason: null,
  createdAt: '2026-12-03T00:00:00.000Z',
});

describe('AuthEventPublisher', () => {
  let publisher: AuthEventPublisher;

  beforeEach(() => {
    mockRedisClient.status = 'ready';
    mockRedisClient.xadd.mockReset();
    mockRedisClient.xadd.mockResolvedValue('1-0');
    mockRedisClient.connect.mockReset();
    mockRedisClient.disconnect.mockReset();
    mockRedisClient.quit.mockReset();
    mockRedisClient.quit.mockResolvedValue('OK');
    mockRedisConstructor.mockReset();
    mockRedisConstructor.mockReturnValue(mockRedisClient);

    publisher = new AuthEventPublisher(mockEnv);
  });

  describe('Redis client configuration', () => {
    it('creates a dedicated Redis client with the expected configuration', () => {
      expect(mockRedisConstructor).toHaveBeenCalledTimes(1);

      const constructorCall = mockRedisConstructor.mock.calls[0];

      expect(constructorCall).toBeDefined();

      const [redisUrl, options] = constructorCall!;

      expect(redisUrl).toBe(REDIS_URL);
      expect(options).toEqual({
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        commandTimeout: 1000,
        retryStrategy: expect.any(Function),
      });

      const retryStrategy = options.retryStrategy;

      expect(retryStrategy).toBeDefined();
      expect(retryStrategy!(1)).toBe(200);
      expect(retryStrategy!(5)).toBe(1000);
      expect(retryStrategy!(30)).toBe(5000);
    });

    it('does not connect to Redis during module initialization', () => {
      publisher.onModuleInit();

      expect(mockRedisClient.connect).not.toHaveBeenCalled();
    });
  });

  describe('publish', () => {
    it('publishes the event to the expected Redis stream', () => {
      const event = createEvent();

      publisher.publish(event);

      expect(mockRedisClient.xadd).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.xadd).toHaveBeenCalledWith(
        'sdk-key-auth-events',
        '*',
        'event',
        expect.any(String),
      );
    });

    it('serializes the complete event with schemaVersion', () => {
      const event = createEvent();
      publisher.publish(event);
      const xaddCall = mockRedisClient.xadd.mock.calls[0];
      expect(xaddCall).toBeDefined();
      const serializedEvent = xaddCall![3];
      expect(serializedEvent).toBeDefined();
      const parsedEvent: unknown = JSON.parse(serializedEvent!);
      expect(parsedEvent).toEqual({
        schemaVersion: 1,
        eventId: event.eventId,
        keyId: event.keyId,
        organizationId: event.organizationId,
        success: event.success,
        reason: event.reason,
        createdAt: event.createdAt,
      });
    });

    it('does not throw synchronously when publishing an event', () => {
      expect(() => publisher.publish(createEvent())).not.toThrow();
    });
  });

  describe('best-effort failure behavior', () => {
    it('does not throw when XADD rejects', () => {
      mockRedisClient.xadd.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      expect(() => publisher.publish(createEvent())).not.toThrow();
    });

    it('does not retry a failed event at the application level', async () => {
      mockRedisClient.xadd.mockRejectedValueOnce(
        new Error('Redis unavailable'),
      );

      const event = createEvent();

      publisher.publish(event);

      await Promise.resolve();

      expect(mockRedisClient.xadd).toHaveBeenCalledTimes(1);
    });

    it('allows a subsequent independent event to be published after a failure', async () => {
      mockRedisClient.xadd
        .mockRejectedValueOnce(new Error('Redis unavailable'))
        .mockResolvedValueOnce('2-0');

      const firstEvent = createEvent();
      const secondEvent = {
        ...createEvent(),
        eventId: 'second-event-id',
      };

      publisher.publish(firstEvent);
      publisher.publish(secondEvent);

      await Promise.resolve();

      expect(mockRedisClient.xadd).toHaveBeenCalledTimes(2);
      expect(mockRedisClient?.xadd?.mock?.calls[0]?.[3]).toContain(
        firstEvent.eventId,
      );
      expect(mockRedisClient?.xadd?.mock?.calls[1]?.[3]).toContain(
        secondEvent.eventId,
      );
    });
  });

  describe('shutdown', () => {
    it('gracefully quits when the Redis client is ready', async () => {
      mockRedisClient.status = 'ready';

      await publisher.onModuleDestroy();

      expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.disconnect).not.toHaveBeenCalled();
    });

    it('disconnects when the Redis client is not ready', async () => {
      mockRedisClient.status = 'connecting';

      await publisher.onModuleDestroy();

      expect(mockRedisClient.disconnect).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.quit).not.toHaveBeenCalled();
    });

    it('disconnects if graceful quit fails', async () => {
      mockRedisClient.status = 'ready';
      mockRedisClient.quit.mockRejectedValueOnce(new Error('Quit failed'));

      await expect(publisher.onModuleDestroy()).resolves.toBeUndefined();

      expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.disconnect).toHaveBeenCalledTimes(1);
    });
  });
});
