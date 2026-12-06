import { DynamicModule, Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { LoggerModule } from 'nestjs-pino';
import { createPinoConfig } from './platform/logging/pino.config';
import { RedisModule } from './platform/redis/redis.module';
import { PrismaModule } from './platform/database/prisma.module';
import { APP_ENV } from './platform/config/app-env.token';
import type { AppEnv } from './platform/config/env.schema';
import { HealthService } from './platform/health/health.service';
import { HealthController } from './platform/health/health.controller';
import { R2Module } from './platform/storage/r2/r2.module';
import { AuthModule } from './auth/auth.module';
import { OrgModule } from './org/org.module';
import { EnvModule } from './environment/env.module';
import { FlagModule } from './flag/flag.module';
import { AuthEventConsumer } from './evaluator/auth-event-consumer';
import { AuthEventPersistenceService } from './evaluator/auth-event-persistence.service';
import { AuthEventWorker } from './evaluator/auth-event-worker.service';
import { AuthEventDlqController } from './auth/auth-event-dlq.controller';
import { PlatformOperatorGuard } from './auth/guards/platform-operator.guard';

@Module({})
export class AppModule {
  static register(config: AppEnv): DynamicModule {
    const isEvaluator = config.APP_ROLE === 'evaluator';
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot(createPinoConfig(config)),
        RedisModule.register(config),
        ...(isEvaluator
          ? []
          : [
              PrismaModule.register(config),
              OrgModule,
              EnvModule,
              AuthModule.register(config),
              FlagModule,
            ]),
        R2Module.register(config),
      ],
      controllers: [
        AppController,
        HealthController,
        ...(isEvaluator ? [] : [AuthEventDlqController]),
      ],
      providers: [
        { provide: APP_ENV, useValue: config },
        AppService,
        HealthService,
        ...(isEvaluator
          ? []
          : [
              AuthEventConsumer,
              AuthEventPersistenceService,
              AuthEventWorker,
              PlatformOperatorGuard,
            ]),
      ],
    };
  }
}
