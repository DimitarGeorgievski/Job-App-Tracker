import {
  Inject,
  Injectable,
  HttpException,
  HttpStatus,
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
import {
  AuthEvent,
  generateAuthEvent,
  SdkAuthenticationReason,
} from './evaluator-auth-event';
import { AuthEventPublisher } from './auth-event-publisher';
import { RateLimitService } from 'src/platform/rate-limit/rate-limit.service';

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  resetAt: number;
}

export class RateLimitExceededException extends HttpException {
  constructor(public readonly rateLimitInfo: RateLimitInfo) {
    super(
      { message: 'Rate limit exceeded', code: 'RATE_LIMIT_EXCEEDED' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

type ResolvedSdkKey = {
  organizationId: string;
};

type ResolvedSdkKeyForAuthentication = ResolvedSdkKey & {
  keyVersion: number;
};

class SdkAuthenticationFailure extends Error {
  constructor(
    readonly reason: SdkAuthenticationReason,
    readonly originalError: unknown,
  ) {
    super('SDK authentication failed');
    this.name = 'SdkAuthenticationFailure';
  }
}

@Injectable()
export class EvaluatorService {
  constructor(
    private readonly redisService: RedisService,
    private readonly r2Service: R2Service,
    private readonly metricsService: MetricsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
    private readonly authEventPublisher: AuthEventPublisher,
    private readonly rateLimitService: RateLimitService,
  ) {}

  private async getActiveSnapshotKey(envId: string): Promise<string | null> {
    const key = await this.redisService
      .getClient()
      .get(`active-snapshot:${envId}`);

    return key ?? null;
  }

  private throwAuthenticationFailure(
    reason: SdkAuthenticationReason,
    error: unknown,
  ): never {
    throw new SdkAuthenticationFailure(reason, error);
  }

  private async executeRedisOperation<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
        error,
      );
    }
  }

  private generateAuthEventSafely(
    keyId: string | null,
    organizationId: string | null,
    success: boolean,
    reason: SdkAuthenticationReason | null,
  ): void {
    try {
      const event: AuthEvent = generateAuthEvent(
        keyId,
        organizationId,
        success,
        reason,
      );
      this.authEventPublisher.publish(event);
    } catch {
      return;
    }
  }

  async resolveSdkKey(
    keyId: string,
    secret: string,
    envId: string,
  ): Promise<ResolvedSdkKey> {
    try {
      const resolved = await this.resolveSdkKeyForAuthentication(
        keyId,
        secret,
        envId,
      );

      return { organizationId: resolved.organizationId };
    } catch (error) {
      if (error instanceof SdkAuthenticationFailure) {
        throw error.originalError;
      }

      throw error;
    }
  }

  private async resolveSdkKeyForAuthentication(
    keyId: string,
    secret: string,
    envId: string,
  ): Promise<ResolvedSdkKeyForAuthentication> {
    let redis: ReturnType<RedisService['getClient']>;

    try {
      redis = this.redisService.getClient();
    } catch (error) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
        error,
      );
    }

    if (redis.status !== 'ready') {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
        new ServiceUnavailableException('Redis is not ready'),
      );
    }

    const reconciliationComplete = await this.executeRedisOperation(() =>
      redis.get('sdk-key:reconciliation:complete'),
    );

    if (reconciliationComplete !== '1') {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.AUTHENTICATION_UNAVAILABLE,
        new ServiceUnavailableException('SDK key reconciliation is incomplete'),
      );
    }

    const isRevoked = await this.executeRedisOperation(() =>
      redis.sismember('sdk-key-revoked', keyId),
    );

    if (isRevoked === 1) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.KEY_REVOKED,
        new UnauthorizedException('SDK key has been revoked'),
      );
    }

    const key = `sdk-key:${keyId}`;
    const storedSecretHash = await this.executeRedisOperation(() =>
      redis.hget(key, 'secretHash'),
    );

    if (!storedSecretHash) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.KEY_NOT_FOUND,
        new UnauthorizedException('SDK key not found in Redis'),
      );
    }

    if (!/^[0-9a-f]{64}$/i.test(storedSecretHash)) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new UnauthorizedException('SDK key stored hash is malformed'),
      );
    }

    const computedHash = createHmac('sha256', this.env.SDK_KEY_PEPPER)
      .update(secret)
      .digest();
    const storedHashBuffer = Buffer.from(storedSecretHash, 'hex');

    if (
      storedHashBuffer.length !== computedHash.length ||
      !timingSafeEqual(computedHash, storedHashBuffer)
    ) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_SECRET,
        new UnauthorizedException('SDK key secret does not match stored hash'),
      );
    }

    const storedExpiresAt = await this.executeRedisOperation(() =>
      redis.hget(key, 'expiresAt'),
    );

    if (storedExpiresAt) {
      const expirationTime = Date.parse(storedExpiresAt);

      if (Number.isNaN(expirationTime)) {
        this.throwAuthenticationFailure(
          SdkAuthenticationReason.INVALID_METADATA,
          new ServiceUnavailableException(
            'SDK key expiration metadata is invalid',
          ),
        );
      }

      if (expirationTime <= Date.now()) {
        this.throwAuthenticationFailure(
          SdkAuthenticationReason.KEY_EXPIRED,
          new UnauthorizedException('SDK key has expired'),
        );
      }
    }

    const storedVersion = await this.executeRedisOperation(() =>
      redis.hget(key, 'version'),
    );

    if (
      storedVersion === null ||
      storedVersion === '' ||
      !/^[0-9]+$/.test(storedVersion)
    ) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new UnauthorizedException(
          'SDK key version metadata is missing or invalid',
        ),
      );
    }

    const keyVersion = Number(storedVersion);

    if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new UnauthorizedException('SDK key version metadata is invalid'),
      );
    }

    const [storedOrganizationId, storedProjectId, storedEnvironmentId] =
      await Promise.all([
        this.executeRedisOperation(() => redis.hget(key, 'organizationId')),
        this.executeRedisOperation(() => redis.hget(key, 'projectId')),
        this.executeRedisOperation(() => redis.hget(key, 'environmentId')),
      ]);

    const organizationId = storedOrganizationId ?? '';
    const projectId = storedProjectId ?? '';
    const environmentId = storedEnvironmentId ?? '';

    const isOrganizationScoped = projectId === '' && environmentId === '';
    const isProjectScoped = projectId !== '' && environmentId === '';
    const isEnvironmentScoped = projectId !== '' && environmentId !== '';

    if (
      organizationId === '' ||
      (!isOrganizationScoped && !isProjectScoped && !isEnvironmentScoped)
    ) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new ServiceUnavailableException(
          'SDK key scope metadata is missing or malformed',
        ),
      );
    }

    const envOwnership = await this.executeRedisOperation(() =>
      redis.hgetall(`env-ownership:${envId}`),
    );

    if (!envOwnership.organizationId || !envOwnership.projectId) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new ServiceUnavailableException(
          'Environment ownership metadata is missing or malformed',
        ),
      );
    }

    const ownershipMatches =
      envOwnership.organizationId === organizationId &&
      (isOrganizationScoped || envOwnership.projectId === projectId) &&
      (!isEnvironmentScoped || environmentId === envId);

    if (!ownershipMatches) {
      this.throwAuthenticationFailure(
        SdkAuthenticationReason.INVALID_METADATA,
        new ForbiddenException(
          'SDK key scope does not match environment ownership',
        ),
      );
    }

    return {
      organizationId,
      keyVersion,
    };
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

    const credentials = authorization.slice('SdkKey '.length);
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

  private extractKeyIdFromMalformedAuth(
    authorization: string | undefined,
  ): string | null {
    if (!authorization || !authorization.startsWith('SdkKey ')) {
      return null;
    }

    const credentials = authorization.slice('SdkKey '.length);
    const colonIndex = credentials.indexOf(':');

    if (colonIndex < 0) {
      return null;
    }

    const potentialKeyId = credentials.slice(0, colonIndex);

    return /^sk_[0-9a-f]{32}$/.test(potentialKeyId) ? potentialKeyId : null;
  }

  async evaluateAuthenticated(
    flagKey: string,
    context: EvaluationContext,
    envId: string,
    authorization: string | undefined,
  ): Promise<{
    evaluationResult: EvaluationResult;
    rateLimitInfo: RateLimitInfo;
  }> {
    let credentials: { keyId: string; secret: string };

    try {
      credentials = this.parseSdkKeyAuthorization(authorization);
    } catch (error) {
      this.generateAuthEventSafely(
        this.extractKeyIdFromMalformedAuth(authorization),
        null,
        false,
        SdkAuthenticationReason.INVALID_FORMAT,
      );
      throw error;
    }

    let resolved: ResolvedSdkKeyForAuthentication;

    try {
      resolved = await this.resolveSdkKeyForAuthentication(
        credentials.keyId,
        credentials.secret,
        envId,
      );
    } catch (error) {
      if (error instanceof SdkAuthenticationFailure) {
        this.generateAuthEventSafely(
          credentials.keyId,
          null,
          false,
          error.reason,
        );
        throw error.originalError;
      }

      throw error;
    }

    this.generateAuthEventSafely(
      credentials.keyId,
      resolved.organizationId,
      true,
      null,
    );

    const rateLimit = await this.rateLimitService.checkRateLimit(
      credentials.keyId,
    );

    const configuredLimit: unknown = this.env.EVALUATOR_RATE_LIMIT_PER_MIN;

    if (
      typeof configuredLimit !== 'number' ||
      !Number.isSafeInteger(configuredLimit) ||
      configuredLimit < 1
    ) {
      throw new ServiceUnavailableException(
        'Rate limit configuration is invalid',
      );
    }

    const rateLimitInfo: RateLimitInfo = {
      limit: configuredLimit,
      remaining: rateLimit.remaining,
      resetAt: rateLimit.resetAt,
    };

    if (!rateLimit.allowed) {
      throw new RateLimitExceededException(rateLimitInfo);
    }

    context['keyVersion'] = resolved.keyVersion;

    const evaluationResult = await this.evaluate(flagKey, context, envId);

    return {
      evaluationResult,
      rateLimitInfo,
    };
  }
}
