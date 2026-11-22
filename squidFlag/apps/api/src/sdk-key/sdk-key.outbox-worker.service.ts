import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
} from '@nestjs/common';
import { RedisService } from '../platform/redis/redis.service';
import { AppEnv } from 'src/platform/config/env.schema';
import { PrismaService } from 'src/platform/database/prisma.service';
import { PinoLogger } from 'nestjs-pino';
import { SdkKeyOutbox } from 'generated/prisma/client';

@Injectable()
export class SdkKeyOutboxWorkerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly processedKeyIds = new Set<string>();
  private readonly workerInterval: NodeJS.Timeout;
  private readonly retryDelay = 1000;

  constructor(
    private readonly redisService: RedisService,
    private readonly prismaService: PrismaService,
    private readonly logger: PinoLogger,

    @Inject('APP_ENV') private readonly env: AppEnv,
  ) {
    this.logger.setContext(SdkKeyOutboxWorkerService.name);
    this.workerInterval = setInterval(
      () => void this.processPendingOutbox(),
      this.retryDelay,
    );
  }

  async onModuleInit(): Promise<void> {
    await this.processPendingOutbox();
  }

  onModuleDestroy(): void {
    clearInterval(this.workerInterval);
  }

  private async processPendingOutbox(): Promise<void> {
    const _client = this.redisService.getClient();
    try {
      const events = await this.prismaService.sdkKeyOutbox.findMany({
        where: { status: 'PENDING' },
        take: 10,
        orderBy: { createdAt: 'asc' },
      });
      for (const event of events) {
        await this.processOutboxEvent(event);
      }
    } catch (_error) {
      this.logger.error(`Outbox worker error`);
    }
  }

  private async processOutboxEvent(event: SdkKeyOutbox): Promise<void> {
    if (this.processedKeyIds.has(event.keyId)) {
      return;
    }

    try {
      switch (event.event) {
        case 'CREATE': {
          const payload = JSON.parse(event.payload as string) as {
            keyId: string;
            organizationId: string;
            projectId: string | null;
            environmentId: string | null;
            secretHash: string;
            version: number;
          };
          await this.handleCreateEvent(payload);
          break;
        }
        case 'REVOKE': {
          const payload = JSON.parse(event.payload as string) as {
            keyId: string;
            organizationId: string;
            projectId: string | null;
            environmentId: string | null;
            version: number;
          };
          await this.handleRevokeEvent(payload);
          break;
        }
        case 'ACTIVATE': {
          const payload = JSON.parse(event.payload as string) as {
            newKeyId: string;
            organizationId: string;
            projectId: string | null;
            environmentId: string | null;
            newSecretHash: string;
            newVersion: number;
          };
          await this.handleActivateEvent(payload);
          break;
        }
        default:
          await this.markFailed(event.id);
      }

      this.processedKeyIds.add(event.keyId);
    } catch (error) {
      this.logger.error(
        `Outbox event processing failed for event ${event.event}`,
      );
      throw error;
    }
  }

  private async handleCreateEvent(payload: {
    keyId: string;
    organizationId: string;
    projectId: string | null;
    environmentId: string | null;
    secretHash: string;
    version: number;
  }): Promise<void> {
    const client = this.redisService.getClient();
    await client.hset(`sdk-key:${payload.keyId}`, {
      secretHash: payload.secretHash,
      version: payload.version.toString(),
      organizationId: payload.organizationId,
      projectId: payload.projectId ?? '',
      environmentId: payload.environmentId ?? '',
    } as const);
  }

  private async handleRevokeEvent(payload: {
    keyId: string;
    organizationId: string;
    projectId: string | null;
    environmentId: string | null;
    version: number;
  }): Promise<void> {
    const client = this.redisService.getClient();
    await client.sadd('sdk-key-revoked', payload.keyId);
  }

  private async handleActivateEvent(payload: {
    newKeyId: string;
    organizationId: string;
    projectId: string | null;
    environmentId: string | null;
    newSecretHash: string;
    newVersion: number;
  }): Promise<void> {
    const client = this.redisService.getClient();
    await client.hset(`sdk-key:${payload.newKeyId}`, {
      secretHash: payload.newSecretHash,
      version: payload.newVersion.toString(),
      organizationId: payload.organizationId,
      projectId: payload.projectId ?? '',
      environmentId: payload.environmentId ?? '',
    } as const);
  }

  private async markFailed(outboxId: string): Promise<void> {
    await this.prismaService.sdkKeyOutbox.update({
      where: { id: outboxId },
      data: { status: 'FAILED', attempts: Number.MAX_SAFE_INTEGER },
    });
  }
}
