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
  ReclaimedAuthEvents,
  RedisAutoClaimResponse,
  RedisStreamMessage,
  RedisStreamResponse,
} from './types/auth-event.type';

const CONSUMER_GROUP = 'sdk-auth-log-workers';
const STREAM_NAME = 'sdk-key-auth-events';
const CONSUMER_BATCH_SIZE = 10;
const CONSUMER_BLOCK_MS = 5000;
const MIN_IDLE_TIME_MS = 10000;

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

    return this.parseStreamResponse(response);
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

    for (const [messageId, fields] of claimed.messages) {
      const serializedEvent = this.getEventPayload(fields);

      if (!serializedEvent) {
        this.logger.warn(
          `Stream message ${messageId} does not contain an event payload`,
        );
        continue;
      }

      const event = this.parseAuthEvent(serializedEvent);

      if (!event) {
        this.logger.warn(
          `Stream message ${messageId} contains an invalid auth event`,
        );
        continue;
      }

      events.push({ messageId, event });
    }

    return {
      events,
      nextCursor: claimed.nextCursor,
    };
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
  private parseAutoClaimResponse(response: unknown): RedisAutoClaimResponse {
    if (!Array.isArray(response) || response.length < 2) {
      throw new Error('Invalid XAUTOCLAIM response');
    }

    const nextCursor: unknown = response[0];
    const rawMessages: unknown = response[1];

    if (typeof nextCursor !== 'string' || !Array.isArray(rawMessages)) {
      throw new Error('Invalid XAUTOCLAIM response structure');
    }

    const messages: RedisStreamMessage[] = [];

    for (const entry of rawMessages as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error('Invalid XAUTOCLAIM message structure');
      }

      const messageId: unknown = entry[0];
      const fields: unknown = entry[1];

      if (
        typeof messageId !== 'string' ||
        (fields !== null &&
          (!Array.isArray(fields) ||
            !fields.every((field: unknown) => typeof field === 'string')))
      ) {
        throw new Error('Invalid XAUTOCLAIM message structure');
      }

      messages.push([messageId, fields]);
    }

    return { nextCursor, messages };
  }
  private parseStreamResponse(
    response: RedisStreamResponse,
  ): ConsumedAuthEvent[] {
    const events: ConsumedAuthEvent[] = [];

    for (const [, messages] of response) {
      for (const [messageId, fields] of messages) {
        const serializedEvent = this.getEventPayload(fields);

        if (!serializedEvent) {
          this.logger.warn(
            `Stream message ${messageId} does not contain an event payload`,
          );
          continue;
        }

        const event = this.parseAuthEvent(serializedEvent);

        if (!event) {
          this.logger.warn(
            `Stream message ${messageId} contains an invalid auth event`,
          );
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
}
