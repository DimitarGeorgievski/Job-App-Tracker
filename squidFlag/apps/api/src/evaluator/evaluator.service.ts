import { Injectable, NotFoundException } from '@nestjs/common';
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

const CACHE_TTL_SECONDS = 1800;

@Injectable()
export class EvaluatorService {
  constructor(
    private readonly redisService: RedisService,
    private readonly r2Service: R2Service,
    private readonly metricsService: MetricsService,
  ) {}

  private async getActiveSnapshotKey(envId: string): Promise<string | null> {
    const key = await this.redisService
      .getClient()
      .get(`active-snapshot:${envId}`);

    return key ?? null;
  }

  private async populateCache(
    envId: string,
    storageKey: string,
  ): Promise<void> {
    await this.redisService
      .getClient()
      .set(`active-snapshot:${envId}`, storageKey, 'EX', CACHE_TTL_SECONDS);
  }

  private async recoverCacheFromManifest(
    envId: string,
  ): Promise<string | null> {
    try {
      const { body: bodyUint8 } = await this.r2Service.getObject(
        `ACTIVE/${envId}/manifest.json`,
      );

      const manifest: { storageKey: string } = JSON.parse(
        Buffer.from(bodyUint8).toString('utf8'),
      ) as { storageKey: string };

      await this.populateCache(envId, manifest.storageKey);

      return manifest.storageKey;
    } catch {
      return null;
    }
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

      const recoveredKey = await this.recoverCacheFromManifest(envId);

      if (recoveredKey) {
        const r2Start = Date.now();

        const { body: bodyUint8 } =
          await this.r2Service.getObject(recoveredKey);

        const snapshot: Snapshot = parseSnapshot(
          Buffer.from(bodyUint8).toString('utf8'),
        );

        if (snapshot.environment.id !== envId) {
          throw new NotFoundException(
            `Active snapshot not found for environment: ${envId}`,
          );
        }

        const result = evaluate(snapshot, context, flagKey);

        this.metricsService.recordR2DownloadDuration(
          'evaluator',
          (Date.now() - r2Start) / 1000,
        );

        return result;
      }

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
