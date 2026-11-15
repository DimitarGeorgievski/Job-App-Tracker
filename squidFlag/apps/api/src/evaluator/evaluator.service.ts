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

@Injectable()
export class EvaluatorService {
  constructor(
    private readonly redisService: RedisService,
    private readonly r2Service: R2Service,
  ) {}

  private async getActiveSnapshotKey(envId: string): Promise<string | null> {
    return await this.redisService
      .getClient()
      .get(`active-snapshot:${envId}`)
      .then((key) => key ?? null);
  }

  async evaluate(
    flagKey: string,
    context: EvaluationContext,
    envId: string,
  ): Promise<EvaluationResult> {
    const storageKey = await this.getActiveSnapshotKey(envId);
    if (!storageKey) {
      throw new NotFoundException(
        `Active snapshot not found for environment: ${envId}`,
      );
    }

    const { body } = await this.r2Service.getObject(storageKey);
    const snapshot: Snapshot = parseSnapshot(
      Buffer.from(body).toString('utf8'),
    );

    if (snapshot.environment.id !== envId) {
      throw new NotFoundException(
        `Active snapshot not found for environment: ${envId}`,
      );
    }

    const result = evaluate(snapshot, context, flagKey);

    return result;
  }
}
