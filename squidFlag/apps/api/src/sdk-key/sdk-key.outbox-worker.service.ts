import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, SdkKeyOutbox } from 'generated/prisma/client';
import type Redis from 'ioredis';
import { PrismaService } from '../platform/database/prisma.service';
import { RedisService } from '../platform/redis/redis.service';
import {
  KeyScopePayload,
  RevokePayload,
  ActivatePayload,
  SdkKeyPayload,
} from './dto/sdkKey-payload.type';

@Injectable()
export class SdkKeyOutboxWorkerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SdkKeyOutboxWorkerService.name);
  private readonly batchSize = 20;
  private readonly pollIntervalMs = 1000;
  private readonly reconciliationIntervalMs = 30000;
  private readonly leaseDurationMs = 60000;
  private readonly baseRetryDelayMs = 1000;
  private readonly maxRetryDelayMs = 60000;
  private readonly advisoryLockA = 728391;
  private readonly advisoryLockB = 1;
  private pollTimer: NodeJS.Timeout | undefined;
  private reconciliationTimer: NodeJS.Timeout | undefined;
  private pollInProgress = false;
  private reconciliationInProgress = false;
  private reconciliationRequested = false;
  private shuttingDown = false;

  constructor(
    private readonly redisService: RedisService,
    private readonly prismaService: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.reconcileFromPostgres();
    await this.processPendingOutbox();

    this.pollTimer = setInterval(() => {
      void this.processPendingOutbox();
    }, this.pollIntervalMs);

    this.reconciliationTimer = setInterval(() => {
      void this.reconcileFromPostgres();
    }, this.reconciliationIntervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }

    if (this.reconciliationTimer) {
      clearInterval(this.reconciliationTimer);
    }

    const deadline = Date.now() + this.leaseDurationMs;

    while (
      (this.pollInProgress || this.reconciliationInProgress) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async acquireAdvisoryLock(
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(
        ${this.advisoryLockA},
        ${this.advisoryLockB}
      )
    `;
  }

  private async recoverExpiredClaims(): Promise<void> {
    const staleBefore = new Date(Date.now() - this.leaseDurationMs);

    await this.prismaService.$transaction(async (tx) => {
      await this.acquireAdvisoryLock(tx);

      await tx.sdkKeyOutbox.updateMany({
        where: {
          status: 'PROCESSING',
          OR: [{ claimedAt: null }, { claimedAt: { lt: staleBefore } }],
        },
        data: {
          status: 'PENDING',
          claimedAt: null,
          nextAttemptAt: new Date(),
          lastError: 'Worker claim expired before completion',
        },
      });
    });
  }

  private async claimBatch(): Promise<SdkKeyOutbox[]> {
    return this.prismaService.$transaction(async (tx) => {
      await this.acquireAdvisoryLock(tx);

      const rows = await tx.$queryRaw<SdkKeyOutbox[]>`
        WITH candidates AS (
          SELECT current_event."id"
          FROM "SdkKeyOutbox" AS current_event
          WHERE current_event."status" = 'PENDING'
            AND (
              current_event."nextAttemptAt" IS NULL
              OR current_event."nextAttemptAt" <= NOW()
            )
            AND NOT EXISTS (
              SELECT 1
              FROM "SdkKeyOutbox" AS earlier_event
              WHERE earlier_event."keyId" = current_event."keyId"
                AND earlier_event."version" < current_event."version"
                AND earlier_event."status" <> 'COMPLETED'
            )
          ORDER BY current_event."createdAt" ASC, current_event."id" ASC
          FOR UPDATE SKIP LOCKED
          LIMIT ${this.batchSize}
        )
        UPDATE "SdkKeyOutbox" AS claimed
        SET "status" = 'PROCESSING',
            "claimedAt" = NOW(),
            "attempts" = claimed."attempts" + 1
        FROM candidates
        WHERE claimed."id" = candidates."id"
        RETURNING claimed.*
      `;

      return rows;
    });
  }

  private async processPendingOutbox(): Promise<void> {
    if (this.pollInProgress || this.shuttingDown) {
      return;
    }

    this.pollInProgress = true;

    try {
      await this.recoverExpiredClaims();

      while (!this.shuttingDown) {
        const batch = await this.claimBatch();

        if (batch.length === 0) {
          break;
        }

        for (const event of batch) {
          if (this.shuttingDown) {
            break;
          }

          await this.processOutboxEvent(event);
        }
      }
    } catch (error) {
      this.logger.error(
        `SDK key outbox polling failed: ${this.errorMessage(error)}`,
      );
    } finally {
      this.pollInProgress = false;
    }
  }

  private async processOutboxEvent(event: SdkKeyOutbox): Promise<void> {
    try {
      await this.prismaService.$transaction(async (tx) => {
        await this.acquireAdvisoryLock(tx);

        const current = await tx.sdkKeyOutbox.findUnique({
          where: { id: event.id },
        });

        if (!current || current.status !== 'PROCESSING') {
          return;
        }

        const redis = this.redisService.getClient();

        await this.applyEvent(redis, current);

        await tx.sdkKeyOutbox.updateMany({
          where: {
            id: current.id,
            status: 'PROCESSING',
          },
          data: {
            status: 'COMPLETED',
            completedAt: new Date(),
            claimedAt: null,
            nextAttemptAt: null,
            lastError: null,
            reconciledAt: new Date(),
          },
        });
      });
    } catch (error) {
      await this.recordFailure(event, error);

      try {
        await this.redisService
          .getClient()
          .set('sdk-key:reconciliation:complete', '0');
      } catch (markerError) {
        this.logger.error(
          `Could not invalidate SDK key reconciliation marker: ${this.errorMessage(markerError)}`,
        );
      }

      void this.reconcileFromPostgres();

      throw error;
    }
  }

  private async applyEvent(redis: Redis, event: SdkKeyOutbox): Promise<void> {
    const payload = this.parsePayload(event.payload);

    switch (event.event) {
      case 'CREATE': {
        const create = payload as KeyScopePayload;

        this.assertKeyPayload(create);

        await this.writeActiveKey(redis, create.keyId, {
          ...create,
          expiresAt: create.expiresAt,
        });
        return;
      }

      case 'REVOKE': {
        const revoke = payload as RevokePayload;

        this.assertRevokePayload(revoke);

        await this.revokeKey(redis, revoke.keyId, revoke.version);
        return;
      }

      case 'ACTIVATE': {
        const activate = payload as ActivatePayload;

        if (
          !activate.newKeyId ||
          !activate.organizationId ||
          !Number.isInteger(activate.newVersion) ||
          activate.newVersion < 1 ||
          !/^[0-9a-f]{64}$/i.test(activate.newSecretHash)
        ) {
          throw new Error('Invalid ACTIVATE outbox payload');
        }

        this.assertScopePayload(activate);

        await this.writeActiveKey(redis, activate.newKeyId, {
          keyId: activate.newKeyId,
          organizationId: activate.organizationId,
          projectId: activate.projectId,
          environmentId: activate.environmentId,
          secretHash: activate.newSecretHash,
          version: activate.newVersion,
          expiresAt: activate.expiresAt,
        });

        return;
      }

      default:
        throw new Error(`Unsupported SDK key outbox event: ${event.event}`);
    }
  }

  private parsePayload(payload: Prisma.JsonValue): SdkKeyPayload {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('SDK key outbox payload must be a JSON object');
    }

    return payload as unknown as SdkKeyPayload;
  }

  private assertScopePayload(payload: {
    organizationId: string;
    projectId: string | null;
    environmentId: string | null;
  }): void {
    if (
      typeof payload.organizationId !== 'string' ||
      payload.organizationId.length === 0
    ) {
      throw new Error('SDK key outbox payload is missing organizationId');
    }

    if (payload.projectId !== null && typeof payload.projectId !== 'string') {
      throw new Error('Invalid SDK key projectId');
    }

    if (
      payload.environmentId !== null &&
      typeof payload.environmentId !== 'string'
    ) {
      throw new Error('Invalid SDK key environmentId');
    }

    if (payload.projectId === null && payload.environmentId !== null) {
      throw new Error('SDK key environment scope requires a projectId');
    }
  }

  private assertKeyPayload(payload: KeyScopePayload): void {
    this.assertScopePayload(payload);

    if (
      typeof payload.keyId !== 'string' ||
      payload.keyId.length === 0 ||
      !Number.isInteger(payload.version) ||
      payload.version < 1 ||
      !/^[0-9a-f]{64}$/i.test(payload.secretHash) ||
      (payload.expiresAt !== null &&
        isNaN(new Date(payload.expiresAt).getTime()))
    ) {
      throw new Error('Invalid CREATE outbox payload');
    }
  }

  private assertRevokePayload(payload: RevokePayload): void {
    this.assertScopePayload(payload);

    if (
      typeof payload.keyId !== 'string' ||
      payload.keyId.length === 0 ||
      !Number.isInteger(payload.version) ||
      payload.version < 1 ||
      (payload.expiresAt !== null &&
        isNaN(new Date(payload.expiresAt).getTime()))
    ) {
      throw new Error('Invalid REVOKE outbox payload');
    }
  }

  private async writeActiveKey(
    redis: Redis,
    keyId: string,
    payload: KeyScopePayload,
  ): Promise<void> {
    const key = `sdk-key:${keyId}`;

    const script = `
      -- If the key is already revoked, do not overwrite it.
      if redis.call('SISMEMBER', 'sdk-key-revoked', ARGV[7]) then
        return 0
      end

      local currentVersion = tonumber(
        redis.call('HGET', KEYS[1], 'version') or '-1'
      )
      local incomingVersion = tonumber(ARGV[1])

      if currentVersion > incomingVersion then
        return 0
      end

      redis.call('HSET', KEYS[1],
        'secretHash', ARGV[2],
        'version', ARGV[1],
        'organizationId', ARGV[3],
        'projectId', ARGV[4],
        'environmentId', ARGV[5],
        'expiresAt', ARGV[6]
      )

      redis.call('SREM', KEYS[2], ARGV[7])

      return 1
    `;

    await redis.eval(
      script,
      3,
      key,
      'sdk-key-revoked',
      String(payload.version),
      payload.secretHash,
      payload.organizationId,
      payload.projectId ?? '',
      payload.environmentId ?? '',
      payload.expiresAt ?? '',
      keyId,
    );
  }

  private async revokeKey(
    redis: Redis,
    keyId: string,
    version: number,
  ): Promise<void> {
    const script = `
      local currentVersion = tonumber(
        redis.call('HGET', KEYS[1], 'version') or '-1'
      )
      local incomingVersion = tonumber(ARGV[2])

      if currentVersion > incomingVersion then
        return 0
      end

      -- Preserve the key and mark it as revoked; keep version watermark.
      -- Do NOT delete the key so that stale CREATE/ACTIVATE events are
      -- caught by the evaluator's revoked-set check and by the Lua
      -- version guard below.
      redis.call('HSET', KEYS[1], 'revoked', '1')
      redis.call('SADD', KEYS[2], ARGV[1])

      return 1
    `;

    await redis.eval(
      script,
      2,
      `sdk-key:${keyId}`,
      'sdk-key-revoked',
      keyId,
      String(version),
    );
  }

  private async recordFailure(
    event: SdkKeyOutbox,
    error: unknown,
  ): Promise<void> {
    const message = this.errorMessage(error).slice(0, 2000);
    const attempts = event.attempts;
    const permanentlyFailed = attempts >= event.maxAttempts;

    const retryDelay = Math.min(
      this.baseRetryDelayMs * 2 ** Math.max(0, attempts - 1),
      this.maxRetryDelayMs,
    );

    try {
      await this.prismaService.sdkKeyOutbox.updateMany({
        where: {
          id: event.id,
          status: 'PROCESSING',
        },
        data: {
          status: permanentlyFailed ? 'FAILED' : 'PENDING',
          claimedAt: null,
          nextAttemptAt: permanentlyFailed
            ? null
            : new Date(Date.now() + retryDelay),
          lastError: message,
        },
      });
    } catch (updateError) {
      this.logger.error(
        `Could not record failure for outbox event ${event.id}: ${this.errorMessage(updateError)}`,
      );
    }

    this.logger.error(
      `SDK key outbox event ${event.id} failed (${permanentlyFailed ? 'permanent' : 'retry scheduled'}): ${message}`,
    );
  }
  private async reconcileOnce(): Promise<void> {
    const redis = this.redisService.getClient();

    try {
      if (redis.status !== 'ready') {
        throw new Error('Redis is not ready for SDK key reconciliation');
      }

      await this.prismaService.$transaction(
        async (tx) => {
          await this.acquireAdvisoryLock(tx);

          await redis.set('sdk-key:reconciliation:complete', '0');

          const sdkKeys = await tx.sdkKey.findMany({
            select: {
              keyId: true,
              organizationId: true,
              projectId: true,
              environmentId: true,
              secretHash: true,
              version: true,
              revokedAt: true,
              expiresAt: true,
            },
            orderBy: { id: 'asc' },
          });

          const environments = await tx.environment.findMany({
            where: { archivedAt: null },
            select: { id: true, organizationId: true, projectId: true },
          });

          await this.clearSdkKeyRedisState(redis);

          const pipeline = redis.pipeline();

          for (const key of sdkKeys) {
            if (key.revokedAt) {
              pipeline.sadd('sdk-key-revoked', key.keyId);
              continue;
            }

            pipeline.hset(`sdk-key:${key.keyId}`, {
              secretHash: key.secretHash,
              version: String(key.version),
              organizationId: key.organizationId,
              projectId: key.projectId ?? '',
              environmentId: key.environmentId ?? '',
              expiresAt:
                key.expiresAt !== null
                  ? new Date(key.expiresAt).toISOString()
                  : '',
            });
          }

          for (const env of environments) {
            pipeline.hset(`env-ownership:${env.id}`, {
              organizationId: env.organizationId,
              projectId: env.projectId ?? '',
            });
          }

          const results = await pipeline.exec();

          if (!results || results.some(([error]) => error !== null)) {
            throw new Error(
              'One or more Redis commands failed during reconciliation',
            );
          }

          await tx.sdkKeyOutbox.updateMany({
            where: {
              status: {
                in: ['PENDING', 'PROCESSING', 'FAILED'],
              },
            },
            data: {
              status: 'COMPLETED',
              completedAt: new Date(),
              claimedAt: null,
              nextAttemptAt: null,
              lastError: null,
              reconciledAt: new Date(),
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          maxWait: 10_000,
          timeout: 120_000,
        },
      );

      await this.prismaService.$transaction(async (tx) => {
        await this.acquireAdvisoryLock(tx);
        await redis.set('sdk-key:reconciliation:complete', '1');
      });

      this.logger.log('SDK key Redis reconciliation completed');
    } catch (error) {
      try {
        await redis.set('sdk-key:reconciliation:complete', '0');
      } catch (markerError) {
        this.logger.error(
          `Could not invalidate SDK key reconciliation marker: ${this.errorMessage(markerError)}`,
        );
      }

      this.logger.error(
        `SDK key Redis reconciliation failed: ${this.errorMessage(error)}`,
      );
    }
  }
  private async reconcileFromPostgres(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    if (this.reconciliationInProgress) {
      this.reconciliationRequested = true;
      return;
    }

    this.reconciliationInProgress = true;

    try {
      do {
        this.reconciliationRequested = false;
        await this.reconcileOnce();
      } while (this.reconciliationRequested && !this.shuttingDown);
    } finally {
      this.reconciliationInProgress = false;
    }
  }

  private async clearSdkKeyRedisState(redis: Redis): Promise<void> {
    let cursor = '0';

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        'sdk-key:*',
        'COUNT',
        500,
      );

      cursor = nextCursor;

      const deletable = keys.filter(
        (key) => key !== 'sdk-key:reconciliation:complete',
      );

      if (deletable.length > 0) {
        await redis.del(...deletable);
      }
    } while (cursor !== '0');

    await redis.del('sdk-key-revoked');
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
