import { Module } from '@nestjs/common';
import { SdkKeyService } from './sdk-key.service';
import { SdkKeyController } from './sdk-key.controller';
import { SdkKeyGuard } from './sdk-key.guard';
import { PrismaModule } from '../platform/database/prisma.module';
import { RedisModule } from '../platform/redis/redis.module';
import { APP_ENV } from 'src/platform/config/app-env.token';
import { SdkKeyOutboxWorkerService } from './sdk-key.outbox-worker.service';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [SdkKeyController],
  providers: [
    SdkKeyService,
    SdkKeyGuard,
    SdkKeyOutboxWorkerService,
    {
      provide: APP_ENV,
      useValue: {
        SDK_KEY_PEPPER: 'pepper',
      } as const,
    },
  ],
  exports: [SdkKeyService, SdkKeyOutboxWorkerService],
})
export class SdkKeyModule {}
