import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { createPinoConfig } from './platform/logging/pino.config';
import { APP_ENV } from './platform/config/app-env.token';
import type { AppEnv } from './platform/config/env.schema';
import { RedisModule } from './platform/redis/redis.module';
import { EvaluatorService } from './evaluator/evaluator.service';
import { EvaluatorController } from './evaluator/evaluator.controller';
import { R2Service } from './platform/storage/r2/r2.service';
import { HealthService } from './platform/health/health.service';
import { HealthController } from './platform/health/health.controller';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthEventPublisher } from './evaluator/auth-event-publisher';
import { MetricsModule } from './platform/metrics/metrics.module';
import { RateLimitService } from './platform/rate-limit/rate-limit.service';

@Module({})
export class EvaluatorAppModule {
  static register(config: AppEnv) {
    return {
      module: EvaluatorAppModule,
      imports: [
        LoggerModule.forRoot(createPinoConfig(config)),
        RedisModule.register(config),
        MetricsModule,
      ],
      controllers: [AppController, HealthController, EvaluatorController],
      providers: [
        { provide: APP_ENV, useValue: config },
        AppService,
        HealthService,
        EvaluatorService,
        R2Service,
        AuthEventPublisher,
        RateLimitService,
      ],
    };
  }
}
