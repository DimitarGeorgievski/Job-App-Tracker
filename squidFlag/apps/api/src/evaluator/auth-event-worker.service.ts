import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
  Inject,
} from '@nestjs/common';
import { AuthEventConsumer } from './auth-event-consumer';
import { AuthEventPersistenceService } from './auth-event-persistence.service';
import { AuthEvent } from './evaluator-auth-event';
import { APP_ENV } from 'src/platform/config/app-env.token';
import { AppEnv } from 'src/platform/config/env.schema';

@Injectable()
export class AuthEventWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthEventWorker.name);
  private isRunning = false;
  private isProcessingBatch = false;
  private processingInterval: NodeJS.Timeout | null = null;
  private inBatchPromise: Promise<void> | null = null;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    private readonly consumer: AuthEventConsumer,
    private readonly persistence: AuthEventPersistenceService,
  ) {}

  onModuleInit(): void {
    if (this.env.APP_ROLE === 'evaluator') {
      this.logger.log(
        'AuthEventWorker disabled: persistence belongs to control plane only',
      );
      return;
    }

    this.isRunning = true;
    this.processingInterval = setInterval(() => {
      void this.processBatch();
    }, 5000);
  }

  async onModuleDestroy(): Promise<void> {
    this.isRunning = false;

    if (this.processingInterval) {
      clearInterval(this.processingInterval);
      this.processingInterval = null;
    }

    if (this.inBatchPromise) {
      try {
        await this.inBatchPromise;
      } catch (error) {
        this.logger.error(
          `In-flight batch failed during shutdown: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    await this.consumer.onModuleDestroy();
  }

  async processBatch(): Promise<void> {
    if (!this.isRunning || this.isProcessingBatch) {
      return;
    }

    this.isProcessingBatch = true;
    this.inBatchPromise = (async () => {
      try {
        try {
          const events = await this.collectAllEvents();

          if (events.length === 0) {
            return;
          }

          for (const { messageId, event } of events) {
            try {
              await this.persistEvent(event);

              try {
                await this.consumer.acknowledgeMessage(messageId);
              } catch (xackError) {
                this.logger.error(
                  `XACK failed for event ${event.eventId}: ${
                    xackError instanceof Error
                      ? xackError.message
                      : String(xackError)
                  }. Message will remain pending for XAUTOCLAIM recovery.`,
                );
              }
            } catch (persistError) {
              this.logger.error(
                `Persistence failed for event ${event.eventId}: ${
                  persistError instanceof Error
                    ? persistError.message
                    : String(persistError)
                }. Message will remain pending for XAUTOCLAIM recovery.`,
              );
            }
          }
        } catch (error) {
          this.logger.error(
            `Error reading events from Redis: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      } finally {
        this.isProcessingBatch = false;
        this.inBatchPromise = null;
      }
    })();

    await this.inBatchPromise;
  }

  private async collectAllEvents(): Promise<
    { messageId: string; event: AuthEvent }[]
  > {
    const events: { messageId: string; event: AuthEvent }[] = [];

    const reclaimed = await this.consumer.reclaimAbandonedEvents('0-0');
    events.push(...reclaimed.events);

    let cursor = reclaimed.nextCursor;
    while (cursor && cursor !== '0-0') {
      const more = await this.consumer.reclaimAbandonedEvents(cursor);
      events.push(...more.events);
      cursor = more.nextCursor;
    }

    const newEvents = await this.consumer.readNewEvents();
    events.push(...newEvents);

    return events;
  }

  private async persistEvent(event: AuthEvent) {
    return this.persistence.persist(event);
  }
}
