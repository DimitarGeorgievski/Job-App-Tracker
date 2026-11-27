import {
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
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

  private async isReconciliationComplete(): Promise<boolean> {
    const redis = this.redisService.getClient();
    if (redis.status !== 'ready') return false;

    return (await redis.get('sdk-key:reconciliation:complete')) === '1';
  }

  async resolveSdkKey(
    keyId: string,
    secret: string,
    envId: string,
  ): Promise<void> {
    const redis = this.redisService.getClient();

    if (redis.status !== 'ready') {
      throw new ServiceUnavailableException('Redis is not ready');
    }

    if (!(await this.isReconciliationComplete())) {
      throw new ServiceUnavailableException(
        'SDK key reconciliation is incomplete',
      );
    }

    if ((await redis.sismember('sdk-key-revoked', keyId)) === 1) {
      throw new UnauthorizedException('SDK key has been revoked');
    }

    const key = `sdk-key:${keyId}`;
    const storedSecretHash = await redis.hget(key, 'secretHash');

    if (!storedSecretHash) {
      throw new UnauthorizedException('SDK key not found in Redis');
    }

    if (!/^[0-9a-f]{64}$/i.test(storedSecretHash)) {
      throw new UnauthorizedException('SDK key stored hash is malformed');
    }

    const computedHash = createHmac('sha256', this.env.SDK_KEY_PEPPER)
      .update(secret)
      .digest();

    const storedHashBuffer = Buffer.from(storedSecretHash, 'hex');

    if (
      storedHashBuffer.length !== computedHash.length ||
      !timingSafeEqual(computedHash, storedHashBuffer)
    ) {
      throw new UnauthorizedException(
        'SDK key secret does not match stored hash',
      );
    }

    const storedExpiresAt = await redis.hget(key, 'expiresAt');
    if (storedExpiresAt) {
      const expirationTime = Date.parse(storedExpiresAt);

      if (Number.isNaN(expirationTime)) {
        throw new ServiceUnavailableException(
          'SDK key expiration metadata is invalid',
        );
      }

      if (expirationTime <= Date.now()) {
        throw new UnauthorizedException('SDK key has expired');
      }
    }

    const storedVersion = await redis.hget(key, 'version');
    if (storedVersion === null || storedVersion === '') {
      throw new UnauthorizedException('SDK key version metadata is missing');
    }

    if (!Number.isInteger(Number(storedVersion)) || Number(storedVersion) < 1) {
      throw new UnauthorizedException('SDK key version metadata is invalid');
    }

    const storedOrganizationId =
      (await redis.hget(key, 'organizationId')) ?? '';
    const storedProjectId = (await redis.hget(key, 'projectId')) ?? '';
    const storedEnvironmentId = (await redis.hget(key, 'environmentId')) ?? '';

    const isOrganizationScoped =
      storedProjectId === '' && storedEnvironmentId === '';

    const isProjectScoped =
      storedProjectId !== '' && storedEnvironmentId === '';

    const isEnvironmentScoped =
      storedProjectId !== '' && storedEnvironmentId !== '';

    if (
      storedOrganizationId === '' ||
      (!isOrganizationScoped && !isProjectScoped && !isEnvironmentScoped)
    ) {
      throw new ServiceUnavailableException(
        'SDK key scope metadata is missing or malformed',
      );
    }

    if (storedEnvironmentId !== '' && storedProjectId === '') {
      throw new ServiceUnavailableException(
        'SDK key environment scope metadata is malformed',
      );
    }

    const envOwnership = await redis.hgetall(`env-ownership:${envId}`);

    if (
      envOwnership.organizationId === undefined ||
      envOwnership.organizationId === '' ||
      envOwnership.projectId === undefined ||
      envOwnership.projectId === ''
    ) {
      throw new ServiceUnavailableException(
        'Environment ownership metadata is missing or malformed',
      );
    }

    const envOrganizationId = envOwnership.organizationId;
    const envProjectId = envOwnership.projectId;

    if (isOrganizationScoped) {
      if (envOrganizationId !== storedOrganizationId) {
        throw new ForbiddenException(
          'SDK key organization does not match environment organization',
        );
      }

      return;
    }

    if (isProjectScoped) {
      if (envOrganizationId !== storedOrganizationId) {
        throw new ForbiddenException(
          'SDK key organization does not match environment organization',
        );
      }

      if (envProjectId !== storedProjectId) {
        throw new ForbiddenException(
          'SDK key project does not match environment project',
        );
      }

      return;
    }

    if (isEnvironmentScoped) {
      if (storedEnvironmentId !== envId) {
        throw new ForbiddenException(
          'SDK key environment does not match requested environment',
        );
      }

      if (envOrganizationId !== storedOrganizationId) {
        throw new ForbiddenException(
          'SDK key organization does not match environment organization',
        );
      }

      if (envProjectId !== storedProjectId) {
        throw new ForbiddenException(
          'SDK key project does not match environment project',
        );
      }

      return;
    }

    throw new ServiceUnavailableException(
      'SDK key scope metadata is missing or malformed',
    );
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
  private parseSdkKeyAuthorization(authorization: string | undefined): {
    keyId: string;
    secret: string;
  } {
    if (!authorization || !authorization.startsWith('SdkKey ')) {
      throw new UnauthorizedException(
        'Missing or malformed SDK key authorization header',
      );
    }

    const credentials = authorization.replace('SdkKey ', '');
    const colonIndex = credentials.indexOf(':');

    if (colonIndex < 1 || colonIndex === credentials.length - 1) {
      throw new UnauthorizedException(
        'Missing or malformed SDK key credentials',
      );
    }

    const keyId = credentials.slice(0, colonIndex);
    const secret = credentials.slice(colonIndex + 1);

    if (!keyId || !secret) {
      throw new UnauthorizedException('Missing SDK key ID or secret');
    }

    return { keyId, secret };
  }

  async evaluateAuthenticated(
    flagKey: string,
    context: EvaluationContext,
    envId: string,
    authorization: string | undefined,
  ): Promise<EvaluationResult> {
    const credentials = this.parseSdkKeyAuthorization(authorization);

    await this.resolveSdkKey(credentials.keyId, credentials.secret, envId);

    const redis = this.redisService.getClient();
    const key = `sdk-key:${credentials.keyId}`;
    const storedVersion = await redis.hget(key, 'version');
    if (storedVersion) {
      context['keyVersion'] = Number(storedVersion);
    }
    return this.evaluate(flagKey, context, envId);
  }
}
