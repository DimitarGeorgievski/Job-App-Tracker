import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { AuthEventConsumer } from 'src/evaluator/auth-event-consumer';
import {
  SdkAuthenticationReason,
  type AuthEvent,
} from 'src/evaluator/evaluator-auth-event';
import type { AppEnv } from 'src/platform/config/env.schema';
import type { RedisStreamResponse } from 'src/evaluator/types/auth-event.type';

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(),
}));

const RedisMock = jest.requireMock<{ default: jest.Mock }>('ioredis').default;

const STREAM_NAME = 'sdk-key-auth-events';
const CONSUMER_GROUP = 'sdk-auth-log-workers';
const CONSUMER_NAME_PATTERN = /^worker-\d+-[0-9a-f-]+$/;

const mockEnv = {
  REDIS_URL: 'redis://localhost:6379',
} as AppEnv;

const successfulEvent: AuthEvent = {
  eventId: 'event-123',
  keyId: 'key-123',
  organizationId: 'org-123',
  success: true,
  reason: null,
  createdAt: '2026-12-03T12:00:00.000Z',
};

const failedEvent: AuthEvent = {
  eventId: 'event-456',
  keyId: 'key-456',
  organizationId: 'org-456',
  success: false,
  reason: SdkAuthenticationReason.KEY_NOT_FOUND,
  createdAt: '2026-12-03T12:01:00.000Z',
};

const mockRedisClient = {
  status: 'ready',
  connect: jest.fn<() => Promise<'OK'>>(),
  xgroup: jest.fn<(...args: (string | number)[]) => Promise<'OK'>>(),
  xreadgroup:
    jest.fn<
      (...args: (string | number)[]) => Promise<RedisStreamResponse | null>
    >(),
  call: jest.fn<(...args: string[]) => Promise<unknown>>(),
  quit: jest.fn<() => Promise<'OK'>>(),
  disconnect: jest.fn<() => void>(),
  eval: jest.fn<(...args: unknown[]) => Promise<[string, number]>>(),
  sismember: jest.fn<(...args: (string | Buffer)[]) => Promise<number>>(),
  hset: jest.fn<(...args: (string | Buffer)[]) => Promise<number>>(),
  hgetall:
    jest.fn<(...args: (string | Buffer)[]) => Promise<[string, string]>>(),
  xack: jest.fn<(...args: (string | number)[]) => Promise<number>>(),
  xrange:
    jest.fn<(...args: (string | number)[]) => Promise<[string, string[]][]>>(),
};

function serializeEvent(
  event: AuthEvent = successfulEvent,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    schemaVersion: 1,
    ...event,
    ...overrides,
  });
}

function streamResponse(
  messages: [string, string[] | null][],
): RedisStreamResponse {
  return [[STREAM_NAME, messages]];
}

function getEvalArgs(): unknown[] {
  const call = mockRedisClient.eval.mock.calls.at(-1);

  if (!call) {
    throw new Error('Expected Redis eval to be called');
  }

  return call;
}

describe('AuthEventConsumer', () => {
  let service: AuthEventConsumer;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisClient.eval.mockResolvedValue(['dlq-1', 1]);
    mockRedisClient.sismember.mockResolvedValue(0);
    mockRedisClient.hset.mockResolvedValue(1);
    mockRedisClient.hgetall.mockResolvedValue(['messageId', 'dlq-1']);
    mockRedisClient.xack.mockResolvedValue(1);
    mockRedisClient.status = 'ready';
    mockRedisClient.xrange.mockResolvedValue([]);
    mockRedisClient.connect.mockResolvedValue('OK');
    mockRedisClient.xgroup.mockResolvedValue('OK');
    mockRedisClient.xreadgroup.mockResolvedValue(null);
    mockRedisClient.call.mockResolvedValue(['0-0', []]);
    mockRedisClient.quit.mockResolvedValue('OK');

    RedisMock.mockImplementation(() => mockRedisClient);
    service = new AuthEventConsumer(mockEnv);
  });
  describe('getDLQMessages', () => {
    const firstMessage = [
      '1710000000000-0',
      [
        'source',
        STREAM_NAME,
        'messageId',
        '1000-0',
        'eventId',
        'event-123',
        'quarantinedAt',
        '2026-12-11T12:00:00.000Z',
        'reason',
        'invalid event',
        'originalFields',
        JSON.stringify(['event', 'payload']),
      ],
    ] as [string, string[]];

    const secondMessage = [
      '1710000000001-0',
      [
        'source',
        STREAM_NAME,
        'messageId',
        '1001-0',
        'eventId',
        'event-456',
        'quarantinedAt',
        '2026-12-11T12:01:00.000Z',
        'reason',
        'invalid event',
        'originalFields',
        JSON.stringify(['event', 'payload-2']),
      ],
    ] as [string, string[]];

    it('returns an empty result when the DLQ is empty', async () => {
      mockRedisClient.xrange.mockResolvedValue([]);

      await expect(service.getDLQMessages()).resolves.toEqual({
        messages: [],
      });

      expect(mockRedisClient.xrange).toHaveBeenCalledWith(
        'sdk-key-auth-events-dlq',
        '-',
        '+',
        'COUNT',
        21,
      );
    });

    it('returns a page and an exclusive next cursor when more messages exist', async () => {
      mockRedisClient.xrange.mockResolvedValue([
        firstMessage,
        secondMessage,
        ['1710000000002-0', ['reason', 'invalid event']],
      ]);

      const result = await service.getDLQMessages('-', 2);

      expect(result.messages).toHaveLength(2);
      expect(result.nextCursor).toBe('(1710000000001-0');
      expect(mockRedisClient.xrange).toHaveBeenCalledWith(
        'sdk-key-auth-events-dlq',
        '-',
        '+',
        'COUNT',
        3,
      );
    });

    it('uses the exclusive cursor for the next page', async () => {
      mockRedisClient.xrange.mockResolvedValue([secondMessage]);

      const result = await service.getDLQMessages('(1710000000000-0', 2);

      expect(mockRedisClient.xrange).toHaveBeenCalledWith(
        'sdk-key-auth-events-dlq',
        '(1710000000000-0',
        '+',
        'COUNT',
        3,
      );

      expect(result.messages).toHaveLength(1);
      expect(result.nextCursor).toBeUndefined();
    });

    it('does not return a cursor when the page has no additional messages', async () => {
      mockRedisClient.xrange.mockResolvedValue([firstMessage]);

      const result = await service.getDLQMessages('-', 2);

      expect(result.nextCursor).toBeUndefined();
    });

    it('preserves malformed original fields', async () => {
      mockRedisClient.xrange.mockResolvedValue([
        [
          '1710000000000-0',
          ['originalFields', '{invalid-json', 'reason', 'invalid event'],
        ],
      ]);

      const result = await service.getDLQMessages();

      expect(result.messages[0]).toMatchObject({
        originalFields: [],
        originalFieldsRaw: '{invalid-json',
        reason: 'invalid event',
      });
    });

    it('preserves unknown DLQ fields', async () => {
      mockRedisClient.xrange.mockResolvedValue([
        ['1710000000000-0', ['customMetadata', 'custom-value']],
      ]);

      const result = await service.getDLQMessages();

      expect(result.messages[0]?.additionalFields).toEqual({
        customMetadata: 'custom-value',
      });
    });

    it('does not invent a quarantine timestamp when it is missing', async () => {
      mockRedisClient.xrange.mockResolvedValue([
        ['1710000000000-0', ['reason', 'invalid event']],
      ]);

      const result = await service.getDLQMessages();

      expect(result.messages[0]?.quarantinedAt).toBeUndefined();
    });

    it.each([0, -1, 101, 1.5, NaN, Infinity])(
      'rejects invalid page size %s',
      async (limit) => {
        await expect(service.getDLQMessages('-', limit)).rejects.toThrow(
          'Limit must be an integer',
        );

        expect(mockRedisClient.xrange).not.toHaveBeenCalled();
      },
    );

    it.each(['invalid', '1710000000000-0', '(invalid', '(1-2-3'])(
      'rejects invalid cursor %s',
      async (cursor) => {
        await expect(service.getDLQMessages(cursor)).rejects.toThrow(
          'Invalid DLQ pagination cursor',
        );

        expect(mockRedisClient.xrange).not.toHaveBeenCalled();
      },
    );

    it('propagates Redis errors', async () => {
      mockRedisClient.xrange.mockRejectedValue(
        new Error('Redis XRANGE failed'),
      );

      await expect(service.getDLQMessages()).rejects.toThrow(
        'Redis XRANGE failed',
      );
    });
  });
  describe('quarantineMessage', () => {
    const messageId = '2000-0';
    const fields = ['event', serializeEvent(successfulEvent)];
    const reason = 'invalid event';

    it('executes the quarantine script with the expected keys and arguments', async () => {
      mockRedisClient.eval.mockResolvedValue(['1710000000000-0', 1]);

      await expect(
        service.quarantineMessage(messageId, fields, reason),
      ).resolves.toEqual({
        dlqId: '1710000000000-0',
        ackResult: 1,
      });

      expect(mockRedisClient.eval).toHaveBeenCalledTimes(1);

      const args = getEvalArgs();

      expect(args[1]).toBe(3);
      expect(args[2]).toBe('sdk-key-auth-events-dlq');
      expect(args[3]).toBe(STREAM_NAME);
      expect(args[4]).toBe('sdk-key-auth-events-dlq-ids');

      expect(args[5]).toBe(CONSUMER_GROUP);
      expect(args[6]).toBe(messageId);
      expect(args[7]).toBe(serializeEvent(successfulEvent));
      expect(args[8]).toBe(STREAM_NAME);
      expect(args[10]).toBe(reason);
      expect(args[11]).toBe(JSON.stringify(fields));
      expect(args[12]).toBe(
        JSON.stringify([STREAM_NAME, CONSUMER_GROUP, messageId]),
      );
    });

    it('uses an empty event ID when the event field is missing', async () => {
      await service.quarantineMessage(messageId, ['other', 'value'], reason);

      expect(getEvalArgs()[7]).toBe('');
    });

    it('uses an empty event ID when the event value is missing', async () => {
      await service.quarantineMessage(messageId, ['event'], reason);

      expect(getEvalArgs()[7]).toBe('');
    });

    it('preserves the original fields in the serialized payload', async () => {
      const originalFields = [
        'event',
        serializeEvent(successfulEvent),
        'extra',
        'original-value',
      ];

      await service.quarantineMessage(messageId, originalFields, reason);

      expect(getEvalArgs()[11]).toBe(JSON.stringify(originalFields));
    });

    it('propagates Redis errors', async () => {
      mockRedisClient.eval.mockRejectedValue(
        new Error('Redis quarantine failed'),
      );

      await expect(
        service.quarantineMessage(messageId, fields, reason),
      ).rejects.toThrow('Redis quarantine failed');
    });

    it('returns the DLQ ID and ACK result from Redis', async () => {
      mockRedisClient.eval.mockResolvedValue(['1710000000001-0', 0]);

      await expect(
        service.quarantineMessage(messageId, fields, reason),
      ).resolves.toEqual({
        dlqId: '1710000000001-0',
        ackResult: 0,
      });
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('creates a dedicated Redis connection with lazy connection', () => {
      expect(RedisMock).toHaveBeenCalledWith(
        mockEnv.REDIS_URL,
        expect.objectContaining({
          lazyConnect: true,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 0,
        }),
      );
    });
  });

  describe('onModuleInit', () => {
    it('connects to Redis and creates the consumer group', async () => {
      await service.onModuleInit();

      expect(mockRedisClient.connect).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.xgroup).toHaveBeenCalledWith(
        'CREATE',
        STREAM_NAME,
        CONSUMER_GROUP,
        '0-0',
        'MKSTREAM',
      );
    });

    it('handles an already existing consumer group', async () => {
      mockRedisClient.xgroup.mockRejectedValue(
        new Error('BUSYGROUP Consumer Group name already exists'),
      );

      await expect(service.onModuleInit()).resolves.toBeUndefined();

      expect(mockRedisClient.connect).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.xgroup).toHaveBeenCalledTimes(1);
    });

    it('propagates Redis errors when creating the consumer group', async () => {
      mockRedisClient.xgroup.mockRejectedValue(
        new Error('Redis connection failed'),
      );

      await expect(service.onModuleInit()).rejects.toThrow(
        'Redis connection failed',
      );

      expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
    });

    it('does not suppress errors unrelated to BUSYGROUP', async () => {
      mockRedisClient.xgroup.mockRejectedValue(
        new Error('ERR invalid stream key'),
      );

      await expect(service.onModuleInit()).rejects.toThrow(
        'ERR invalid stream key',
      );
    });

    it('propagates connection errors', async () => {
      mockRedisClient.connect.mockRejectedValue(
        new Error('Unable to connect to Redis'),
      );

      await expect(service.onModuleInit()).rejects.toThrow(
        'Unable to connect to Redis',
      );

      expect(mockRedisClient.xgroup).not.toHaveBeenCalled();
    });
  });

  describe('readNewEvents', () => {
    it('reads new events using the expected consumer group arguments', async () => {
      await service.readNewEvents();

      expect(mockRedisClient.xreadgroup).toHaveBeenCalledWith(
        'GROUP',
        CONSUMER_GROUP,
        expect.stringMatching(CONSUMER_NAME_PATTERN),
        'COUNT',
        10,
        'BLOCK',
        5000,
        'STREAMS',
        STREAM_NAME,
        '>',
      );
    });

    it('returns an empty array when Redis returns null', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(null);

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('parses a valid successful authentication event', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([
          ['1000-0', ['event', serializeEvent(successfulEvent)]],
        ]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([
        {
          messageId: '1000-0',
          event: successfulEvent,
        },
      ]);
    });

    it('parses a valid failed authentication event', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1001-0', ['event', serializeEvent(failedEvent)]]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([
        {
          messageId: '1001-0',
          event: failedEvent,
        },
      ]);
    });

    it('parses multiple events from one stream response', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([
          ['1000-0', ['event', serializeEvent(successfulEvent)]],
          ['1001-0', ['event', serializeEvent(failedEvent)]],
        ]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([
        { messageId: '1000-0', event: successfulEvent },
        { messageId: '1001-0', event: failedEvent },
      ]);
    });

    it('parses events from multiple streams', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue([
        [STREAM_NAME, [['1000-0', ['event', serializeEvent(successfulEvent)]]]],
        [
          'another-stream',
          [['1001-0', ['event', serializeEvent(failedEvent)]]],
        ],
      ]);

      await expect(service.readNewEvents()).resolves.toEqual([
        { messageId: '1000-0', event: successfulEvent },
        { messageId: '1001-0', event: failedEvent },
      ]);
    });

    it('ignores messages without an event field', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['other-field', 'value']]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('ignores messages with null fields', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', null]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('ignores messages with invalid JSON', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['event', '{invalid-json']]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('ignores messages with an empty event payload', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['event', '']]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('propagates Redis read errors', async () => {
      mockRedisClient.xreadgroup.mockRejectedValue(
        new Error('Redis read failed'),
      );

      await expect(service.readNewEvents()).rejects.toThrow(
        'Redis read failed',
      );
    });
  });

  describe('reclaimAbandonedEvents', () => {
    it('calls XAUTOCLAIM with the expected arguments', async () => {
      await service.reclaimAbandonedEvents();

      expect(mockRedisClient.call).toHaveBeenCalledWith(
        'XAUTOCLAIM',
        STREAM_NAME,
        CONSUMER_GROUP,
        expect.stringMatching(CONSUMER_NAME_PATTERN),
        '10000',
        '0-0',
        'COUNT',
        '10',
      );
    });

    it('uses the supplied cursor', async () => {
      mockRedisClient.call.mockResolvedValue(['2000-0', []]);

      const result = await service.reclaimAbandonedEvents('1500-0');

      expect(mockRedisClient.call).toHaveBeenCalledWith(
        'XAUTOCLAIM',
        STREAM_NAME,
        CONSUMER_GROUP,
        expect.stringMatching(CONSUMER_NAME_PATTERN),
        '10000',
        '1500-0',
        'COUNT',
        '10',
      );

      expect(result).toEqual({
        events: [],
        nextCursor: '2000-0',
        quarantined: [],
      });
    });

    it('returns reclaimed valid events and the next cursor', async () => {
      mockRedisClient.call.mockResolvedValue([
        '3000-0',
        [['2000-0', ['event', serializeEvent(successfulEvent)]]],
        [],
      ]);

      await expect(service.reclaimAbandonedEvents()).resolves.toEqual({
        events: [
          {
            messageId: '2000-0',
            event: successfulEvent,
          },
        ],
        nextCursor: '3000-0',
        quarantined: [],
      });
    });

    it('returns multiple reclaimed events', async () => {
      mockRedisClient.call.mockResolvedValue([
        '3000-0',
        [
          ['2000-0', ['event', serializeEvent(successfulEvent)]],
          ['2001-0', ['event', serializeEvent(failedEvent)]],
        ],
        [],
      ]);

      await expect(service.reclaimAbandonedEvents()).resolves.toEqual({
        events: [
          { messageId: '2000-0', event: successfulEvent },
          { messageId: '2001-0', event: failedEvent },
        ],
        nextCursor: '3000-0',
        quarantined: [],
      });
    });

    it('ignores reclaimed messages without event payloads', async () => {
      mockRedisClient.call.mockResolvedValue([
        '3000-0',
        [['2000-0', ['other-field', 'value']]],
        [],
      ]);

      await expect(service.reclaimAbandonedEvents()).resolves.toEqual({
        events: [],
        nextCursor: '3000-0',
        quarantined: [
          {
            messageId: '2000-0',
            reason: 'invalid event',
          },
        ],
      });
    });

    it('ignores reclaimed messages with null fields', async () => {
      mockRedisClient.call.mockResolvedValue([
        '3000-0',
        [['2000-0', null]],
        [],
      ]);

      await expect(service.reclaimAbandonedEvents()).resolves.toEqual({
        events: [],
        nextCursor: '3000-0',
        quarantined: [],
      });
    });

    it('ignores reclaimed messages with invalid event JSON', async () => {
      mockRedisClient.call.mockResolvedValue([
        '3000-0',
        [['2000-0', ['event', '{invalid-json']]],
        [],
      ]);

      await expect(service.reclaimAbandonedEvents()).resolves.toEqual({
        events: [],
        nextCursor: '3000-0',
        quarantined: [
          {
            messageId: '2000-0',
            reason: 'invalid event',
          },
        ],
      });
    });

    it('throws when XAUTOCLAIM response is not an array', async () => {
      mockRedisClient.call.mockResolvedValue(null);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM response',
      );
    });

    it('throws when XAUTOCLAIM response has fewer than two elements', async () => {
      mockRedisClient.call.mockResolvedValue(['0-0']);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM response',
      );
    });

    it('throws when the next cursor is invalid', async () => {
      mockRedisClient.call.mockResolvedValue([123, []]);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM response structure',
      );
    });

    it('throws when the messages collection is invalid', async () => {
      mockRedisClient.call.mockResolvedValue(['0-0', 'invalid']);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM response structure',
      );
    });

    it('throws when a reclaimed message has an invalid structure', async () => {
      mockRedisClient.call.mockResolvedValue(['0-0', [['2000-0']]]);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM message structure',
      );
    });

    it('throws when a reclaimed message has an invalid ID', async () => {
      mockRedisClient.call.mockResolvedValue([
        '0-0',
        [[123, ['event', serializeEvent()]]],
      ]);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM message structure',
      );
    });

    it('throws when reclaimed message fields contain non-string values', async () => {
      mockRedisClient.call.mockResolvedValue([
        '0-0',
        [['2000-0', ['event', 123]]],
      ]);

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'Invalid XAUTOCLAIM message structure',
      );
    });

    it('propagates XAUTOCLAIM Redis errors', async () => {
      mockRedisClient.call.mockRejectedValue(new Error('XAUTOCLAIM failed'));

      await expect(service.reclaimAbandonedEvents()).rejects.toThrow(
        'XAUTOCLAIM failed',
      );
    });
  });

  describe('authentication event validation', () => {
    const invalidEvents: [string, Record<string, unknown>][] = [
      ['unsupported schema version', { schemaVersion: 2 }],
      ['missing event ID', { eventId: undefined }],
      ['empty event ID', { eventId: '' }],
      ['invalid success type', { success: 'true' }],
      ['invalid key ID type', { keyId: 123 }],
      ['invalid organization ID type', { organizationId: 123 }],
      ['invalid authentication reason', { reason: 'UNKNOWN_REASON' }],
      ['invalid creation date type', { createdAt: 123 }],
      ['invalid creation date value', { createdAt: 'not-a-date' }],
      [
        'successful event with a failure reason',
        {
          success: true,
          reason: SdkAuthenticationReason.KEY_NOT_FOUND,
        },
      ],
      [
        'failed event without a reason',
        {
          success: false,
          reason: null,
        },
      ],
    ];

    it.each(invalidEvents)(
      'ignores an event with %s',
      async (_description, overrides) => {
        mockRedisClient.xreadgroup.mockResolvedValue(
          streamResponse([
            ['1000-0', ['event', serializeEvent(successfulEvent, overrides)]],
          ]),
        );

        await expect(service.readNewEvents()).resolves.toEqual([]);
      },
    );

    it('ignores a JSON array instead of an event object', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['event', JSON.stringify([])]]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('ignores a JSON null value', async () => {
      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['event', 'null']]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([]);
    });

    it('accepts null key and organization IDs', async () => {
      const event: AuthEvent = {
        ...successfulEvent,
        keyId: null,
        organizationId: null,
      };

      mockRedisClient.xreadgroup.mockResolvedValue(
        streamResponse([['1000-0', ['event', serializeEvent(event)]]]),
      );

      await expect(service.readNewEvents()).resolves.toEqual([
        { messageId: '1000-0', event },
      ]);
    });

    it('accepts every supported authentication failure reason', async () => {
      const reasons = Object.values(SdkAuthenticationReason);

      for (const reason of reasons) {
        const event: AuthEvent = {
          ...failedEvent,
          reason,
        };

        mockRedisClient.xreadgroup.mockResolvedValue(
          streamResponse([['1000-0', ['event', serializeEvent(event)]]]),
        );

        await expect(service.readNewEvents()).resolves.toEqual([
          { messageId: '1000-0', event },
        ]);
      }
    });
  });

  describe('onModuleDestroy', () => {
    it('gracefully quits a ready Redis connection', async () => {
      mockRedisClient.status = 'ready';

      await service.onModuleDestroy();

      expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.disconnect).not.toHaveBeenCalled();
    });

    it('disconnects when Redis is not ready', async () => {
      mockRedisClient.status = 'connecting';

      await service.onModuleDestroy();

      expect(mockRedisClient.quit).not.toHaveBeenCalled();
      expect(mockRedisClient.disconnect).toHaveBeenCalledTimes(1);
    });

    it('does nothing when Redis connection has already ended', async () => {
      mockRedisClient.status = 'end';

      await service.onModuleDestroy();

      expect(mockRedisClient.quit).not.toHaveBeenCalled();
      expect(mockRedisClient.disconnect).not.toHaveBeenCalled();
    });

    it('disconnects when graceful quit fails', async () => {
      mockRedisClient.status = 'ready';
      mockRedisClient.quit.mockRejectedValue(new Error('Redis quit failed'));

      await service.onModuleDestroy();

      expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
      expect(mockRedisClient.disconnect).toHaveBeenCalledTimes(1);
    });
  });
});
