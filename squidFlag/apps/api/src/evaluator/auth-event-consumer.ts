import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import { APP_ENV } from '../platform/config/app-env.token';
import type { AppEnv } from '../platform/config/env.schema';
import {
  SdkAuthenticationReason,
  type AuthEvent,
} from './evaluator-auth-event';
import type {
  ConsumedAuthEvent,
  DLQMessage,
  ReclaimedAuthEvents,
  RedisStreamResponse,
} from './types/auth-event.type';

const CONSUMER_GROUP = 'sdk-auth-log-workers';
const STREAM_NAME = 'sdk-key-auth-events';
const DLQ_STREAM_NAME = 'sdk-key-auth-events-dlq';
const CONSUMER_BATCH_SIZE = 10;
const CONSUMER_BLOCK_MS = 5000;
const MIN_IDLE_TIME_MS = 10000;
const MAX_RETRIES = 5;
const MAX_DLQ_PAGE_SIZE = 100;
const DEFAULT_DLQ_PAGE_SIZE = 20;

const QUARANTINE_LUA_SCRIPT = `

local dlq_stream = KEYS[1]
local source_stream = KEYS[2]
local idempotency_hash = KEYS[3]

local consumer_group = ARGV[1]
local message_id = ARGV[2]
local event_id = ARGV[3]
local source = ARGV[4]
local quarantined_at = ARGV[5]
local reason = ARGV[6]
local original_fields = ARGV[7]
local idempotency_key = ARGV[8]

if not consumer_group or consumer_group == '' then
  return redis.error_reply('consumer_group must not be empty')
end

if not message_id or message_id == '' then
  return redis.error_reply('message_id must not be empty')
end

if not source or source == '' then
  return redis.error_reply('source must not be empty')
end

if not quarantined_at or quarantined_at == '' then
  return redis.error_reply('quarantined_at must not be empty')
end

if not reason or reason == '' then
  return redis.error_reply('reason must not be empty')
end

if not original_fields or original_fields == '' then
  return redis.error_reply('original_fields must not be empty')
end

if not idempotency_key or idempotency_key == '' then
  return redis.error_reply('idempotency_key must not be empty')
end

local function key_type(key)
  return redis.call('TYPE', key).ok
end

local dlq_type = key_type(dlq_stream)
local source_type = key_type(source_stream)
local index_type = key_type(idempotency_hash)

if dlq_type ~= 'none' and dlq_type ~= 'stream' then
  return redis.error_reply('DLQ key must be a stream')
end

if source_type ~= 'stream' then
  return redis.error_reply('Source key must be a stream')
end

if index_type ~= 'none' and index_type ~= 'hash' then
  return redis.error_reply('Idempotency index must be a hash')
end

local existing_dlq_id = redis.call(
  'HGET',
  idempotency_hash,
  idempotency_key
)

if existing_dlq_id then
  local ack_result = redis.call(
    'XACK',
    source_stream,
    consumer_group,
    message_id
  )

  return { existing_dlq_id, ack_result }
end

local dlq_id = redis.call(
  'XADD',
  dlq_stream,
  '*',
  'source', source,
  'messageId', message_id,
  'eventId', event_id,
  'quarantinedAt', quarantined_at,
  'reason', reason,
  'originalFields', original_fields
)

redis.call(
  'HSET',
  idempotency_hash,
  idempotency_key,
  dlq_id
)

local ack_result = redis.call(
  'XACK',
  source_stream,
  consumer_group,
  message_id
)

return { dlq_id, ack_result }
`;

@Injectable()
export class AuthEventConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthEventConsumer.name);
  private readonly client: Redis;
  private readonly consumerName: string;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {
    this.client = new Redis(this.env.REDIS_URL, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    });

    this.consumerName = `worker-${process.pid}-${randomUUID()}`;
  }

  async onModuleInit(): Promise<void> {
    await this.client.connect();

    try {
      await this.ensureConsumerGroup();
    } catch (error) {
      await this.closeConnection();
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.closeConnection();
  }

  async readNewEvents(): Promise<ConsumedAuthEvent[]> {
    const response = await this.client.xreadgroup(
      'GROUP',
      CONSUMER_GROUP,
      this.consumerName,
      'COUNT',
      CONSUMER_BATCH_SIZE,
      'BLOCK',
      CONSUMER_BLOCK_MS,
      'STREAMS',
      STREAM_NAME,
      '>',
    );

    if (!response) {
      return [];
    }

    const events = await this.parseStreamResponse(response);

    return events;
  }

  async reclaimAbandonedEvents(cursor = '0-0'): Promise<ReclaimedAuthEvents> {
    const response: unknown = await this.client.call(
      'XAUTOCLAIM',
      STREAM_NAME,
      CONSUMER_GROUP,
      this.consumerName,
      String(MIN_IDLE_TIME_MS),
      cursor,
      'COUNT',
      String(CONSUMER_BATCH_SIZE),
    );

    const claimed = this.parseAutoClaimResponse(response);
    const events: ConsumedAuthEvent[] = [];
    const quarantined: { messageId: string; reason: string }[] = [];

    for (const [messageId, fields] of claimed.messages) {
      const xpendingInfo = await this.getXPendingInfo(messageId);
      const deliveryCount = xpendingInfo ? xpendingInfo.deliveryCount : 0;

      if (deliveryCount >= MAX_RETRIES) {
        const serializedEvent = this.getEventPayload(fields);
        let failureReason = 'max retries exceeded';

        if (!serializedEvent) {
          failureReason = 'invalid event after max retries';
          await this.quarantineMessage(messageId, fields || [], failureReason);
          quarantined.push({ messageId, reason: failureReason });
          continue;
        }

        const event = this.parseAuthEvent(serializedEvent);

        if (!event) {
          failureReason = 'invalid event after max retries';
          await this.quarantineMessage(messageId, fields || [], failureReason);
          quarantined.push({ messageId, reason: failureReason });
          continue;
        }

        await this.quarantineMessage(messageId, fields || [], failureReason);
        quarantined.push({ messageId, reason: failureReason });
        continue;
      }

      const serializedEvent = this.getEventPayload(fields);

      if (!serializedEvent) {
        this.logger.warn(
          `Stream message ${messageId} does not contain an event payload`,
        );
        if (fields) {
          await this.quarantineMessage(messageId, fields, 'invalid event');
          quarantined.push({ messageId, reason: 'invalid event' });
        }
        continue;
      }

      const event = this.parseAuthEvent(serializedEvent);

      if (!event) {
        this.logger.warn(
          `Stream message ${messageId} contains an invalid auth event`,
        );
        if (fields) {
          await this.quarantineMessage(messageId, fields, 'invalid event');
          quarantined.push({ messageId, reason: 'invalid event' });
        }
        continue;
      }

      events.push({ messageId, event });
    }

    return {
      events,
      nextCursor: claimed.nextCursor,
      quarantined,
    };
  }

  async quarantineMessage(
    messageId: string,
    fields: string[],
    reason: string,
  ): Promise<{ dlqId: string; ackResult: number }> {
    const quarantinedAt = new Date().toISOString();
    const source = STREAM_NAME;
    let eventId = '';

    for (let index = 0; index < fields.length - 1; index += 2) {
      const value = fields[index + 1];
      if (fields[index] === 'event' && typeof value === 'string') {
        eventId = value;
        break;
      }
    }

    const originalFields = JSON.stringify(fields);
    const idempotencyKey = JSON.stringify([source, CONSUMER_GROUP, messageId]);

    try {
      const result = (await this.client.eval(
        QUARANTINE_LUA_SCRIPT,
        3,
        DLQ_STREAM_NAME,
        STREAM_NAME,
        'sdk-key-auth-events-dlq-ids',
        CONSUMER_GROUP,
        messageId,
        eventId,
        source,
        quarantinedAt,
        reason,
        originalFields,
        idempotencyKey,
      )) as [string, number];

      return {
        dlqId: result[0],
        ackResult: result[1],
      };
    } catch (error) {
      this.logger.error(
        `Failed to quarantine message ${messageId} atomically: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  }

  async acknowledgeMessage(messageId: string): Promise<void> {
    try {
      const result = await this.client.xack(
        STREAM_NAME,
        CONSUMER_GROUP,
        messageId,
      );
      if (result === 0) {
        this.logger.warn(
          `XACK returned 0 for message ${messageId}; message may already be acknowledged`,
        );
      }
    } catch (error) {
      this.logger.error(
        `XACK failed for message ${messageId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  }

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await this.client.xgroup(
        'CREATE',
        STREAM_NAME,
        CONSUMER_GROUP,
        '0-0',
        'MKSTREAM',
      );

      this.logger.log(
        `Consumer group '${CONSUMER_GROUP}' created for stream '${STREAM_NAME}'`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (message.includes('BUSYGROUP')) {
        this.logger.log(`Consumer group '${CONSUMER_GROUP}' already exists`);
        return;
      }

      throw error;
    }
  }

  private parseAutoClaimResponse(response: unknown): {
    nextCursor: string;
    messages: [string, string[] | null][];
  } {
    if (!Array.isArray(response) || response.length < 2) {
      throw new Error('Invalid XAUTOCLAIM response');
    }

    const nextCursor: unknown = response[0];

    if (typeof nextCursor !== 'string') {
      throw new Error('Invalid XAUTOCLAIM response structure');
    }

    const nextCursorString: string = String(nextCursor);

    let rawMessages: unknown[];

    if (response.length >= 3 && Array.isArray(response[2])) {
      rawMessages = response[1] as unknown[];
    } else if (Array.isArray(response[1])) {
      rawMessages = response[1] as unknown[];
    } else {
      throw new Error('Invalid XAUTOCLAIM response structure');
    }

    const messages: [string, string[] | null][] = [];

    for (const entry of rawMessages) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string'
      ) {
        throw new Error('Invalid XAUTOCLAIM message structure');
      }

      if (entry[1] === null || entry[1] === undefined) {
        continue;
      }

      if (!Array.isArray(entry[1])) {
        throw new Error('Invalid XAUTOCLAIM message structure');
      }

      if (!entry[1].every((field) => typeof field === 'string')) {
        throw new Error('Invalid XAUTOCLAIM message structure');
      }

      messages.push([entry[0], entry[1]]);
    }

    return { nextCursor: nextCursorString, messages };
  }

  private async parseStreamResponse(
    response: RedisStreamResponse,
  ): Promise<ConsumedAuthEvent[]> {
    const events: ConsumedAuthEvent[] = [];

    for (const [, messages] of response) {
      for (const [messageId, fields] of messages) {
        const serializedEvent = this.getEventPayload(fields);

        if (!serializedEvent) {
          if (fields) {
            await this.quarantineMessage(messageId, fields, 'invalid event');
          }
          continue;
        }

        const event = this.parseAuthEvent(serializedEvent);

        if (!event) {
          if (fields) {
            await this.quarantineMessage(messageId, fields, 'invalid event');
          }
          continue;
        }

        events.push({
          messageId,
          event,
        });
      }
    }

    return events;
  }

  private getEventPayload(fields: string[] | null): string | null {
    if (!fields) {
      return null;
    }

    for (let index = 0; index < fields.length - 1; index += 2) {
      if (fields[index] === 'event') {
        return fields[index + 1] ?? null;
      }
    }

    return null;
  }

  private async getXPendingInfo(
    messageId: string,
  ): Promise<{ idleTime: number; deliveryCount: number } | null> {
    try {
      const response = await this.client.call(
        'XPENDING',
        'INFO',
        STREAM_NAME,
        CONSUMER_GROUP,
      );

      if (!response || typeof response !== 'object') {
        return null;
      }

      const pending = response as Array<{
        messageId: string;
        idleTime: number;
        consumer: string;
        lastDeliveryTime: number;
        deliveryCount?: number;
      }>;

      const messageEntry = pending.find(
        (entry) => entry.messageId === messageId,
      );

      if (!messageEntry) {
        return null;
      }

      const deliveryCount =
        messageEntry.deliveryCount !== undefined
          ? messageEntry.deliveryCount
          : 0;

      return {
        idleTime: messageEntry.idleTime,
        deliveryCount,
      };
    } catch {
      return null;
    }
  }

  private parseAuthEvent(serializedEvent: string): AuthEvent | null {
    let parsed: unknown;

    try {
      parsed = JSON.parse(serializedEvent);
    } catch {
      return null;
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }

    const candidate = parsed as Record<string, unknown>;

    if (
      candidate.schemaVersion !== 1 ||
      typeof candidate.eventId !== 'string' ||
      candidate.eventId.length === 0 ||
      typeof candidate.success !== 'boolean' ||
      (candidate.keyId !== null && typeof candidate.keyId !== 'string') ||
      (candidate.organizationId !== null &&
        typeof candidate.organizationId !== 'string') ||
      (candidate.reason !== null &&
        !Object.values(SdkAuthenticationReason).includes(
          candidate.reason as SdkAuthenticationReason,
        )) ||
      typeof candidate.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(candidate.createdAt))
    ) {
      return null;
    }

    if (
      (candidate.success && candidate.reason !== null) ||
      (!candidate.success && candidate.reason === null)
    ) {
      return null;
    }

    return {
      eventId: candidate.eventId,
      keyId: candidate.keyId,
      organizationId: candidate.organizationId,
      success: candidate.success,
      reason: candidate.reason as SdkAuthenticationReason | null,
      createdAt: candidate.createdAt,
    };
  }

  private async closeConnection(): Promise<void> {
    if (this.client.status === 'end') {
      return;
    }

    if (this.client.status === 'ready') {
      try {
        await this.client.quit();
        return;
      } catch (error) {
        this.logger.warn(
          `Failed to gracefully close Redis connection: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    this.client.disconnect();
  }

  async getDLQMessages(
    cursor = '-',
    limit = DEFAULT_DLQ_PAGE_SIZE,
  ): Promise<{
    messages: DLQMessage[];
    nextCursor?: string;
  }> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_DLQ_PAGE_SIZE
    ) {
      throw new Error(
        `Limit must be an integer between 1 and ${MAX_DLQ_PAGE_SIZE}`,
      );
    }

    if (cursor !== '-' && !/^\(\d+-\d+$/.test(cursor)) {
      throw new Error('Invalid DLQ pagination cursor');
    }

    const response = await this.client.xrange(
      DLQ_STREAM_NAME,
      cursor,
      '+',
      'COUNT',
      limit + 1,
    );

    if (!response || response.length === 0) {
      return { messages: [] };
    }

    const hasMore = response.length > limit;
    const page = response.slice(0, limit);

    const messages: DLQMessage[] = page.map(([messageId, fields]) => {
      const fieldMap: Record<string, string> = {};

      for (let index = 0; index < fields.length - 1; index += 2) {
        const key = fields[index];
        const value = fields[index + 1];

        if (key !== undefined && value !== undefined) {
          fieldMap[key] = value;
        }
      }

      const knownFields = new Set([
        'source',
        'messageId',
        'eventId',
        'quarantinedAt',
        'reason',
        'originalFields',
      ]);

      const additionalFields: Record<string, string> = {};

      for (const [key, value] of Object.entries(fieldMap)) {
        if (!knownFields.has(key)) {
          additionalFields[key] = value;
        }
      }

      const originalFieldsRaw = fieldMap.originalFields;
      let originalFields: string[] = [];

      if (originalFieldsRaw !== undefined) {
        try {
          const parsed: unknown = JSON.parse(originalFieldsRaw);

          if (
            Array.isArray(parsed) &&
            parsed.every((field): field is string => typeof field === 'string')
          ) {
            originalFields = parsed;
          }
        } catch {
          originalFields = [];
        }
      }

      return {
        messageId,
        source: fieldMap.source ?? STREAM_NAME,
        consumerGroup: CONSUMER_GROUP,
        originalMessageId: fieldMap.messageId || undefined,
        eventId: fieldMap.eventId || undefined,
        quarantinedAt: fieldMap.quarantinedAt || undefined,
        reason: fieldMap.reason || undefined,
        originalFields,
        originalFieldsRaw:
          originalFieldsRaw !== undefined && originalFields.length === 0
            ? originalFieldsRaw
            : undefined,
        additionalFields:
          Object.keys(additionalFields).length > 0
            ? additionalFields
            : undefined,
      };
    });

    return {
      messages,
      nextCursor: hasMore ? `(${page[page.length - 1]![0]}` : undefined,
    };
  }
}
