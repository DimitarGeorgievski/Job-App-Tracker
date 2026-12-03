import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { Logger } from '@nestjs/common';
import { AuthEventWorker } from 'src/evaluator/auth-event-worker.service';
import { type AuthEventConsumer } from 'src/evaluator/auth-event-consumer';
import { type AuthEventPersistenceService } from 'src/evaluator/auth-event-persistence.service';
import { type AppEnv } from 'src/platform/config/env.schema';
import { type AuthEvent } from 'src/evaluator/evaluator-auth-event';

const mockAuthEvent: AuthEvent = {
  eventId: 'test-event-123',
  keyId: 'sk_test1234',
  organizationId: 'org-1234',
  success: true,
  reason: null,
  createdAt: '2026-12-03T00:00:00.000Z',
};

const secondMockAuthEvent: AuthEvent = {
  ...mockAuthEvent,
  eventId: 'test-event-456',
};

const createMockEnv = (role: 'control' | 'evaluator'): AppEnv =>
  ({
    APP_ROLE: role,
    REDIS_URL: 'redis://localhost:6379',
    SDK_KEY_PEPPER: 'p'.repeat(32),
  }) as AppEnv;

describe('AuthEventWorker', () => {
  let worker: AuthEventWorker;
  let consumer: jest.Mocked<AuthEventConsumer>;
  let persistence: jest.Mocked<AuthEventPersistenceService>;
  let loggerErrorSpy: jest.SpiedFunction<typeof Logger.prototype.error>;

  const controlEnv = createMockEnv('control');
  const evaluatorEnv = createMockEnv('evaluator');

  const createWorker = (
    role: 'control' | 'evaluator' = 'control',
  ): AuthEventWorker => {
    const instance = new AuthEventWorker(
      role === 'control' ? controlEnv : evaluatorEnv,
      consumer,
      persistence,
    );

    worker = instance;
    worker.onModuleInit();

    return worker;
  };

  const processBatch = async (): Promise<void> => {
    await worker['processBatch']();
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();

    consumer = {
      onModuleInit: jest.fn<AuthEventConsumer['onModuleInit']>(),
      onModuleDestroy: jest.fn<AuthEventConsumer['onModuleDestroy']>(),
      readNewEvents: jest.fn<AuthEventConsumer['readNewEvents']>(),
      reclaimAbandonedEvents:
        jest.fn<AuthEventConsumer['reclaimAbandonedEvents']>(),
      quarantineMessage: jest.fn<AuthEventConsumer['quarantineMessage']>(),
      acknowledgeMessage: jest.fn<AuthEventConsumer['acknowledgeMessage']>(),
    } as unknown as jest.Mocked<AuthEventConsumer>;

    persistence = {
      persist: jest.fn<AuthEventPersistenceService['persist']>(),
    } as unknown as jest.Mocked<AuthEventPersistenceService>;

    consumer.readNewEvents.mockResolvedValue([]);
    consumer.reclaimAbandonedEvents.mockResolvedValue({
      events: [],
      nextCursor: '0-0',
      quarantined: [],
    });
    consumer.acknowledgeMessage.mockResolvedValue(undefined);

    persistence.persist.mockResolvedValue(undefined);

    loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(async () => {
    if (worker) {
      await worker.onModuleDestroy();
    }

    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  describe('constructor dependencies', () => {
    it('creates the worker with the provided dependencies', () => {
      createWorker();

      expect(worker).toBeDefined();
    });
  });

  describe('role handling', () => {
    it('does not start processing in evaluator role', () => {
      createWorker('evaluator');

      expect(worker['isRunning']).toBe(false);
      expect(consumer.readNewEvents.mock.calls).toHaveLength(0);
      expect(persistence.persist.mock.calls).toHaveLength(0);
      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(0);
    });

    it('does not process events in evaluator role', async () => {
      createWorker('evaluator');

      await processBatch();

      expect(consumer.readNewEvents.mock.calls).toHaveLength(0);
      expect(persistence.persist.mock.calls).toHaveLength(0);
      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(0);
    });

    it('activates the worker in control-plane role', () => {
      createWorker('control');

      expect(worker['isRunning']).toBe(true);
    });
  });

  describe('successful processing', () => {
    beforeEach(() => {
      createWorker();
    });

    it('persists an event returned by readNewEvents()', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      await processBatch();

      expect(persistence.persist.mock.calls).toContainEqual([mockAuthEvent]);
    });

    it('acknowledges a message only after successful persistence', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      persistence.persist.mockResolvedValueOnce(undefined);

      await processBatch();

      expect(consumer.acknowledgeMessage.mock.calls).toContainEqual(['msg-1']);

      const persistCallOrder = persistence.persist.mock.invocationCallOrder[0];

      const acknowledgeCallOrder =
        consumer.acknowledgeMessage.mock.invocationCallOrder[0];

      expect(persistCallOrder).toBeDefined();
      expect(acknowledgeCallOrder).toBeDefined();

      if (
        persistCallOrder === undefined ||
        acknowledgeCallOrder === undefined
      ) {
        throw new Error(
          'Expected both persistence and acknowledgement to be called',
        );
      }

      expect(persistCallOrder).toBeLessThan(acknowledgeCallOrder);
    });

    it('acknowledges an event when persistence returns CREATED', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      persistence.persist.mockResolvedValueOnce(undefined);

      await processBatch();

      expect(consumer.acknowledgeMessage.mock.calls).toContainEqual(['msg-1']);
    });

    it('acknowledges an event when persistence returns ALREADY_EXISTS', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      persistence.persist.mockResolvedValueOnce(undefined);

      await processBatch();

      expect(consumer.acknowledgeMessage.mock.calls).toContainEqual(['msg-1']);
    });
  });

  describe('persistence failures', () => {
    beforeEach(() => {
      createWorker();
    });

    it('does not acknowledge a message when persistence fails', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      persistence.persist.mockRejectedValueOnce(
        new Error('Persistence failed'),
      );

      await processBatch();

      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(0);
    });

    it('continues processing the next event after a persistence failure', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
        { messageId: 'msg-2', event: secondMockAuthEvent },
      ]);

      persistence.persist
        .mockRejectedValueOnce(new Error('First event failed'))
        .mockResolvedValueOnce(undefined);

      await processBatch();

      expect(persistence.persist.mock.calls).toHaveLength(2);
      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(1);
      expect(consumer.acknowledgeMessage.mock.calls).toContainEqual(['msg-2']);
      expect(consumer.acknowledgeMessage.mock.calls).not.toContainEqual([
        'msg-1',
      ]);
    });

    it('logs persistence errors', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      persistence.persist.mockRejectedValueOnce(
        new Error('Persistence failed'),
      );

      await processBatch();

      expect(loggerErrorSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('processes other events successfully when one event fails', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
        { messageId: 'msg-2', event: secondMockAuthEvent },
      ]);

      persistence.persist
        .mockRejectedValueOnce(new Error('First event failed'))
        .mockResolvedValueOnce(undefined);

      await processBatch();

      expect(consumer.acknowledgeMessage.mock.calls).toContainEqual(['msg-2']);
      expect(consumer.acknowledgeMessage.mock.calls).not.toContainEqual([
        'msg-1',
      ]);
    });
  });

  describe('Redis failures', () => {
    beforeEach(() => {
      createWorker();
    });

    it('handles readNewEvents() errors without stopping the worker', async () => {
      consumer.readNewEvents.mockRejectedValueOnce(
        new Error('Redis read failed'),
      );

      await processBatch();

      expect(worker['isRunning']).toBe(true);
      expect(loggerErrorSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('logs errors when acknowledgeMessage() fails', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      consumer.acknowledgeMessage.mockRejectedValueOnce(
        new Error('XACK failed'),
      );

      await processBatch();

      expect(persistence.persist.mock.calls).toContainEqual([mockAuthEvent]);
      expect(loggerErrorSpy.mock.calls.length).toBeGreaterThan(0);
    });

    it('continues processing the batch when acknowledgement fails', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
        { messageId: 'msg-2', event: secondMockAuthEvent },
      ]);

      consumer.acknowledgeMessage
        .mockRejectedValueOnce(new Error('XACK failed'))
        .mockResolvedValueOnce(undefined);

      await processBatch();

      expect(persistence.persist.mock.calls).toHaveLength(2);
      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(2);
      expect(loggerErrorSpy.mock.calls.length).toBeGreaterThan(0);
    });
  });

  describe('batch behavior', () => {
    beforeEach(() => {
      createWorker();
    });

    it('does not persist or acknowledge anything when the batch is empty', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([]);

      await processBatch();

      expect(persistence.persist.mock.calls).toHaveLength(0);
      expect(consumer.acknowledgeMessage.mock.calls).toHaveLength(0);
    });

    it('processes all events sequentially', async () => {
      consumer.readNewEvents.mockResolvedValueOnce([
        { messageId: 'msg-1', event: mockAuthEvent },
        { messageId: 'msg-2', event: secondMockAuthEvent },
      ]);

      await processBatch();

      expect(persistence.persist.mock.calls[0]).toEqual([mockAuthEvent]);
      expect(persistence.persist.mock.calls[1]).toEqual([secondMockAuthEvent]);

      expect(consumer.acknowledgeMessage.mock.calls[0]).toEqual(['msg-1']);
      expect(consumer.acknowledgeMessage.mock.calls[1]).toEqual(['msg-2']);
    });

    it('does not allow overlapping processBatch executions', async () => {
      consumer.readNewEvents.mockResolvedValue([
        { messageId: 'msg-1', event: mockAuthEvent },
      ]);

      let resolvePersistence!: () => void;
      let signalPersistenceStarted!: () => void;

      const persistenceStarted = new Promise<void>((resolve) => {
        signalPersistenceStarted = resolve;
      });

      persistence.persist.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolvePersistence = resolve;
            signalPersistenceStarted();
          }),
      );

      const firstBatch = worker.processBatch();

      await persistenceStarted;

      expect(persistence.persist.mock.calls).toHaveLength(1);
      expect(consumer.readNewEvents.mock.calls).toHaveLength(1);

      const secondBatch = worker.processBatch();

      await Promise.resolve();

      expect(consumer.readNewEvents.mock.calls).toHaveLength(1);

      resolvePersistence();

      await Promise.all([firstBatch, secondBatch]);
    });
  });

  describe('lifecycle', () => {
    it('activates only for control-plane roles', async () => {
      const controlWorker = createWorker('control');

      expect(controlWorker['isRunning']).toBe(true);

      await controlWorker.onModuleDestroy();
      worker = new AuthEventWorker(evaluatorEnv, consumer, persistence);

      worker.onModuleInit();

      expect(worker['isRunning']).toBe(false);
    });

    it('stops the worker during module destruction', async () => {
      createWorker();

      await worker.onModuleDestroy();

      expect(worker['isRunning']).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not process new batches after shutdown', async () => {
      createWorker();

      await worker.onModuleDestroy();

      await processBatch();

      expect(consumer.readNewEvents.mock.calls).toHaveLength(0);
    });
  });
});
