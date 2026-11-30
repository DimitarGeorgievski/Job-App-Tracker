import {
  Inject,
  Logger,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import { APP_ENV } from '../platform/config/app-env.token';
import type { AppEnv } from '../platform/config/env.schema';
import { type AuthEvent } from './evaluator-auth-event';

@Injectable()
export class AuthEventPublisher implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger;
  private readonly client: Redis;
  private readonly streamName = 'sdk-key-auth-events';

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {
    this.logger = new Logger('AuthEventPublisher');
    this.client = new Redis(this.env.REDIS_URL, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 1000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
    });
  }

  onModuleInit(): void {
    this.logger.log('AuthEventPublisher initialized with lazy connect');
  }

  async onModuleDestroy(): Promise<void> {
    try {
      if (this.client.status === 'ready') {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch {
      this.client.disconnect();
    }
  }

  publish(event: AuthEvent): void {
    void this.publishInternal(event).catch(() => undefined);
  }

  private async publishInternal(event: AuthEvent): Promise<void> {
    const serializedEvent = JSON.stringify({
      schemaVersion: 1,
      eventId: event.eventId,
      keyId: event.keyId,
      organizationId: event.organizationId,
      success: event.success,
      reason: event.reason,
      createdAt: event.createdAt,
    });

    await this.client.xadd(this.streamName, '*', 'event', serializedEvent);
  }
}
