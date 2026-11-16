import { Injectable } from '@nestjs/common';
import { Counter, Histogram, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  private readonly registry = new Registry();

  readonly evaluatorCacheHits = new Counter({
    name: 'squidflag_evaluator_cache_hits_total',
    help: 'Total number of evaluator cache hits',
    labelNames: ['role'],
    registers: [],
  });

  readonly evaluatorCacheMisses = new Counter({
    name: 'squidflag_evaluator_cache_misses_total',
    help: 'Total number of evaluator cache misses',
    labelNames: ['role'],
    registers: [],
  });

  readonly cacheErrors = new Counter({
    name: 'squidflag_cache_errors_total',
    help: 'Total number of cache errors',
    labelNames: ['role'],
    registers: [],
  });

  readonly evaluationDuration = new Histogram({
    name: 'squidflag_evaluation_duration_seconds',
    help: 'Duration of flag evaluations in seconds',
    labelNames: ['role'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [],
  });

  readonly r2DownloadDuration = new Histogram({
    name: 'squidflag_r2_download_duration_seconds',
    help: 'Duration of R2 snapshot downloads in seconds',
    labelNames: ['role'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [],
  });

  constructor() {
    this.registry.registerMetric(this.evaluatorCacheHits);
    this.registry.registerMetric(this.evaluatorCacheMisses);
    this.registry.registerMetric(this.cacheErrors);
    this.registry.registerMetric(this.evaluationDuration);
    this.registry.registerMetric(this.r2DownloadDuration);
  }

  incrementCacheHits(role: string) {
    this.evaluatorCacheHits.inc({ role });
  }

  incrementCacheMisses(role: string) {
    this.evaluatorCacheMisses.inc({ role });
  }

  incrementCacheErrors(role: string) {
    this.cacheErrors.inc({ role });
  }

  recordEvaluationDuration(role: string, duration: number) {
    this.evaluationDuration.observe({ role }, duration);
  }

  recordR2DownloadDuration(role: string, duration: number) {
    this.r2DownloadDuration.observe({ role }, duration);
  }

  getMetrics() {
    return this.registry.metrics();
  }
}
