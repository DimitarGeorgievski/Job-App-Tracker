import { Module } from '@nestjs/common';
import { EvaluatorService } from './evaluator.service';
import { EvaluatorController } from './evaluator.controller';
import { RedisModule } from '../platform/redis/redis.module';
import { R2Service } from '../platform/storage/r2/r2.service';
import { MetricsModule } from '../platform/metrics/metrics.module';

@Module({
  imports: [RedisModule, MetricsModule],
  providers: [EvaluatorService, R2Service],
  controllers: [EvaluatorController],
  exports: [EvaluatorService],
})
export class EvaluatorModule {}
