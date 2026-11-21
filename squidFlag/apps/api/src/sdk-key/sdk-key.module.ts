import { Module } from '@nestjs/common';
import { SdkKeyService } from './sdk-key.service';
import { SdkKeyController } from './sdk-key.controller';
import { SdkKeyGuard } from './sdk-key.guard';
import { PrismaModule } from '../platform/database/prisma.module';
import { RedisModule } from '../platform/redis/redis.module';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [SdkKeyController],
  providers: [SdkKeyService, SdkKeyGuard],
  exports: [SdkKeyService],
})
export class SdkKeyModule {}
