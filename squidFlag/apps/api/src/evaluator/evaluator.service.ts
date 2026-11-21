import {
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RedisService } from '../platform/redis/redis.service';
import { R2Service } from '../platform/storage/r2/r2.service';
import {
  parseSnapshot,
  type Snapshot,
  type EvaluationContext,
  type EvaluationResult,
} from '@squidflag/contracts';
import { evaluate } from '@squidflag/flag-engine';
import { MetricsService } from '../platform/metrics/metrics.service';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { APP_ENV } from 'src/platform/config/app-env.token';
import { AppEnv } from 'src/platform/config/env.schema';

@Injectable()
export class EvaluatorService {
  constructor(
    private readonly redisService: RedisService,
    private readonly r2Service: R2Service,
    private readonly metricsService: MetricsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  private async getActiveSnapshotKey(envId: string): Promise<string | null> {
    const key = await this.redisService
      .getClient()
      .get(`active-snapshot:${envId}`);

    return key ?? null;
  }
  async resolveSdkKey(
    keyId: string,
    secret: string,
    envId: string,
  ): Promise<boolean> {
    const redis = this.redisService.getClient();

    if (redis.status !== 'ready') {
      throw new ServiceUnavailableException(
        'SDK key resolution is temporarily unavailable',
      );
    }

    const storedSecretHash = await redis.hget(`sdk-key:${keyId}`, 'secretHash');
    if (!storedSecretHash) {
      return false;
    }

    const computedHash = createHmac('sha256', this.env.SDK_KEY_PEPPER)
      .update(secret)
      .digest();

    if (!/^[0-9a-f]{64}$/i.test(storedSecretHash)) {
      return false;
    }

    const storedHashBuffer = Buffer.from(storedSecretHash, 'hex');

    if (
      storedHashBuffer.length !== computedHash.length ||
      !timingSafeEqual(computedHash, storedHashBuffer)
    ) {
      return false;
    }

    const storedProjId = await redis.hget(`sdk-key:${keyId}`, 'projectId');
    const storedEnvId = await redis.hget(`sdk-key:${keyId}`, 'environmentId');

    if (!storedProjId && !storedEnvId) {
      return true;
    }

    if (storedProjId && storedEnvId) {
      if (storedEnvId !== envId) {
        return false;
      }
      return true;
    }

    if (storedEnvId && storedProjId) {
      if (storedEnvId !== envId) {
        return false;
      }
      return true;
    }

    return false;
  }

  async evaluate(
    flagKey: string,
    context: EvaluationContext,
    envId: string,
  ): Promise<EvaluationResult> {
    const startTime = Date.now();

    try {
      const storageKey = await this.getActiveSnapshotKey(envId);

      if (storageKey) {
        this.metricsService.incrementCacheHits('evaluator');

        const { body: bodyUint8 } = await this.r2Service.getObject(storageKey);

        const snapshot: Snapshot = parseSnapshot(
          Buffer.from(bodyUint8).toString('utf8'),
        );

        if (snapshot.environment.id !== envId) {
          throw new NotFoundException(
            `Active snapshot not found for environment: ${envId}`,
          );
        }

        return evaluate(snapshot, context, flagKey);
      }

      this.metricsService.incrementCacheMisses('evaluator');

      this.metricsService.incrementCacheErrors('evaluator');

      throw new NotFoundException(
        `Active snapshot not found for environment: ${envId}`,
      );
    } finally {
      const duration = (Date.now() - startTime) / 1000;
      this.metricsService.recordEvaluationDuration('evaluator', duration);
    }
  }
}
