import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { APP_ENV } from 'src/platform/config/app-env.token';
import { AppEnv } from 'src/platform/config/env.schema';

@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);
  private readonly luaScript = `
  local key = KEYS[1]
  local ttl = tonumber(ARGV[1])

  local current = redis.call('INCR', key)

  if current == 1 then
    redis.call('EXPIRE', key, ttl)
  end

  local remainingTtl = redis.call('TTL', key)

  return { current, remainingTtl }
`;

  private readonly rateLimitPerWindow: number;
  private readonly windowSeconds: number;

  constructor(
    @Inject(RedisService) private readonly redisService: RedisService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {
    this.rateLimitPerWindow = this.env.EVALUATOR_RATE_LIMIT_PER_MIN;
    this.windowSeconds = this.env.EVALUATOR_RATE_LIMIT_WINDOW_S;
  }

  async checkRateLimit(keyId: string): Promise<{
    allowed: boolean;
    remaining: number;
    resetAt: number;
  }> {
    const windowSeconds = this.windowSeconds;
    const limitPerWindow = this.rateLimitPerWindow;

    try {
      const redis = this.redisService.getClient();

      if (redis.status !== 'ready') {
        throw new ServiceUnavailableException({
          message: 'Evaluation service temporarily unavailable',
          code: 'EVALUATION_UNAVAILABLE',
        });
      }

      const key = `rate-limit:sdk-key:${keyId}`;
      const result = await redis.eval(
        this.luaScript,
        1,
        key,
        windowSeconds.toString(),
      );

      if (!Array.isArray(result) || result.length !== 2) {
        this.logger.error(
          { keyId, result },
          'Rate limiter returned unexpected result',
        );

        throw new ServiceUnavailableException({
          message: 'Evaluation service temporarily unavailable',
          code: 'EVALUATION_UNAVAILABLE',
        });
      }
      if (
        result.length !== 2 ||
        !Number.isSafeInteger(Number(result[0])) ||
        Number(result[0]) < 1 ||
        !Number.isSafeInteger(Number(result[1])) ||
        Number(result[1]) < 1 ||
        Number(result[1]) > windowSeconds
      ) {
        this.logger.error(
          { keyId, result },
          'Rate limiter returned invalid result',
        );

        throw new ServiceUnavailableException({
          message: 'Evaluation service temporarily unavailable',
          code: 'EVALUATION_UNAVAILABLE',
        });
      }
      const current = Number(result[0]);
      const remainingTtl = Number(result[1]);
      const remaining = Math.max(0, limitPerWindow - current);
      const resetAt = Math.floor(Date.now() / 1000) + remainingTtl;

      return {
        allowed: current <= limitPerWindow,
        remaining,
        resetAt,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }

      this.logger.error(
        { keyId, error },
        'Rate limiter Redis operation failed',
      );

      throw new ServiceUnavailableException({
        message: 'Evaluation service temporarily unavailable',
        code: 'EVALUATION_UNAVAILABLE',
      });
    }
  }
}
