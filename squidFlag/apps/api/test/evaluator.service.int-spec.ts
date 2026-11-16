import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import {
  type Snapshot,
  type EvaluationResult,
  type EvaluationContext,
} from '@squidflag/contracts';
import { EvaluatorService } from 'src/evaluator/evaluator.service';
import { type RedisService } from 'src/platform/redis/redis.service';
import { type R2Service } from 'src/platform/storage/r2/r2.service';
import { MetricsService } from 'src/platform/metrics/metrics.service';

const ENV_ID = '01934f2a-7b3c-7abc-8def-0123456789ab';
const STORAGE_KEY = `snapshots/${ENV_ID}/1.json`;
const mkSnapshot: Snapshot = {
  schemaVersion: 1,
  environment: {
    id: ENV_ID,
    key: 'production',
    version: 1,
    draftRevision: 0,
  },
  flags: {
    'feature-a': {
      type: 'BOOLEAN',
      enabled: true,
      defaultValue: false,
      rules: [
        {
          id: '01934f2a-7b3c-7abc-8def-0123456789ac',
          priority: 10,
          conditions: [
            { operator: 'equals', attribute: 'country', value: 'US' },
          ],
          value: true,
        },
      ],
    },
  },
};

function mkContext(country?: string): EvaluationContext {
  return country ? { country } : {};
}

const US_RESULT: EvaluationResult = {
  value: true,
  reason: 'rule-match',
  ruleId: '01934f2a-7b3c-7abc-8def-0123456789ac',
};
const UK_RESULT: EvaluationResult = {
  value: false,
  reason: 'default-value',
  ruleId: undefined,
};

describe('EvaluatorService', () => {
  type RedisClient = ReturnType<RedisService['getClient']>;

  let service: EvaluatorService;
  let redisClient: {
    get: jest.Mock<RedisClient['get']>;
    set: jest.Mock<RedisClient['set']>;
  };
  let redisService: RedisService;
  let r2Service: {
    getObject: jest.Mock<R2Service['getObject']>;
  };
  let metricsService: MetricsService;
  beforeEach(() => {
    metricsService = new MetricsService();
    redisClient = {
      get: jest.fn<RedisClient['get']>(),
      set: jest.fn<RedisClient['set']>(),
    };
    redisClient.get.mockResolvedValue(null);
    redisClient.set.mockResolvedValue('OK');
    redisService = {
      getClient: () => redisClient as unknown as RedisClient,
    } as RedisService;
    r2Service = {
      getObject: jest.fn<R2Service['getObject']>(),
    };

    service = new EvaluatorService(
      redisService,
      r2Service as unknown as R2Service,
      metricsService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('evaluate', () => {
    beforeEach(() => {
      redisClient.get.mockResolvedValue(STORAGE_KEY);
    });

    describe('successful evaluation', () => {
      beforeEach(() => {
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from(JSON.stringify(mkSnapshot)),
          checksum: 'abc123',
        });
      });

      it('looks up Redis coordination key and fetches from R2', async () => {
        const result = await service.evaluate(
          'feature-a',
          mkContext('US'),
          ENV_ID,
        );

        expect(redisClient.get).toHaveBeenCalledWith(
          `active-snapshot:${ENV_ID}`,
        );
        expect(r2Service.getObject).toHaveBeenCalledWith(STORAGE_KEY);
        expect(result).toEqual(US_RESULT);
      });

      it('parses the snapshot from R2 body', async () => {
        const result = await service.evaluate(
          'feature-a',
          mkContext('US'),
          ENV_ID,
        );

        expect(result).toEqual(US_RESULT);
      });

      it('evaluates flag using flag-engine', async () => {
        const result = await service.evaluate(
          'feature-a',
          mkContext('US'),
          ENV_ID,
        );
        expect(result).toEqual(US_RESULT);
      });

      it('evaluates flag with UK context returning false', async () => {
        const result = await service.evaluate(
          'feature-a',
          mkContext('UK'),
          ENV_ID,
        );
        expect(result).toEqual(UK_RESULT);
      });
    });

    describe('missing Redis coordination key', () => {
      beforeEach(() => {
        redisClient.get.mockResolvedValue(null);
        r2Service.getObject.mockRejectedValue(new Error('Object not found'));
      });

      it('recovers from R2 manifest when Redis key is missing', async () => {
        // First call: retrieve manifest from R2
        r2Service.getObject.mockResolvedValueOnce({
          body: Buffer.from(JSON.stringify({ storageKey: STORAGE_KEY })),
          checksum: 'abc123',
        });
        // Second call: retrieve snapshot using recovered storageKey
        r2Service.getObject.mockResolvedValueOnce({
          body: Buffer.from(JSON.stringify(mkSnapshot)),
          checksum: 'abc123',
        });

        const result = await service.evaluate(
          'feature-a',
          mkContext('US'),
          ENV_ID,
        );
        expect(redisClient.set).toHaveBeenCalledWith(
          `active-snapshot:${ENV_ID}`,
          STORAGE_KEY,
          'EX',
          1800,
        );
        expect(redisClient.get).toHaveBeenCalledWith(
          `active-snapshot:${ENV_ID}`,
        );
        expect(r2Service.getObject).toHaveBeenCalledWith(
          `ACTIVE/${ENV_ID}/manifest.json`,
        );
        expect(r2Service.getObject).toHaveBeenCalledWith(STORAGE_KEY);
        expect(result).toEqual(US_RESULT);
      });

      it('throws when manifest is not available', async () => {
        redisClient.get.mockResolvedValue(null);
        r2Service.getObject.mockRejectedValueOnce(
          new Error('Manifest not found'),
        );
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow(
          `Active snapshot not found for environment: ${ENV_ID}`,
        );
        expect(r2Service.getObject).toHaveBeenCalledWith(
          `ACTIVE/${ENV_ID}/manifest.json`,
        );
      });
    });
    describe('Redis get error', () => {
      beforeEach(() => {
        redisClient.get.mockRejectedValue(new Error('Redis get failed'));
      });
      it('propagates Redis get errors', async () => {
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow('Redis get failed');
        expect(r2Service.getObject).not.toHaveBeenCalled();
      });
    });
    describe('R2 retrieval failures', () => {
      beforeEach(() => {
        redisClient.get.mockResolvedValue(STORAGE_KEY);
        r2Service.getObject.mockRejectedValue(new Error('R2 retrieval failed'));
      });
      it('propagates R2 retrieval failures', async () => {
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow('R2 retrieval failed');

        expect(r2Service.getObject).toHaveBeenCalledWith(STORAGE_KEY);
      });
    });
    describe('invalid/malformed snapshot', () => {
      beforeEach(() => {
        redisClient.get.mockResolvedValue(STORAGE_KEY);
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from('not-valid-json'),
          checksum: 'abc123',
        });
      });

      it('throws when snapshot parsing fails', async () => {
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow();
      });
    });

    describe('invalid snapshot schema', () => {
      beforeEach(() => {
        redisClient.get.mockResolvedValue(STORAGE_KEY);
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              environment: {
                id: ENV_ID,
                key: 'production',
                version: 1,
                draftRevision: 0,
              },
              flags: 'invalid',
            }),
          ),
          checksum: 'abc123',
        });
      });
      it('throws when snapshot belongs to a different environment', async () => {
        const differentEnvironmentSnapshot: Snapshot = {
          ...mkSnapshot,
          environment: {
            ...mkSnapshot.environment,
            id: '01934f2a-7b3c-7abc-8def-0123456789ac',
          },
        };
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from(JSON.stringify(differentEnvironmentSnapshot)),
          checksum: 'abc123',
        });
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow(
          `Active snapshot not found for environment: ${ENV_ID}`,
        );
      });
      it('throws when snapshot schema validation fails', async () => {
        await expect(
          service.evaluate('feature-a', mkContext('US'), ENV_ID),
        ).rejects.toThrow();
      });
    });

    it('throws when flag does not exist in snapshot', async () => {
      r2Service.getObject.mockResolvedValue({
        body: Buffer.from(JSON.stringify(mkSnapshot)),
        checksum: 'abc123',
      });
      await expect(
        service.evaluate('non-existent-flag', mkContext('US'), ENV_ID),
      ).rejects.toThrow('Flag non-existent-flag not found in snapshot');
    });

    describe('empty context', () => {
      it('evaluates correctly with empty context', async () => {
        redisClient.get.mockResolvedValue(STORAGE_KEY);
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from(JSON.stringify(mkSnapshot)),
          checksum: 'abc123',
        });

        const result = await service.evaluate('feature-a', {}, ENV_ID);
        expect(result).toEqual({
          value: false,
          reason: 'default-value',
          ruleId: undefined,
        });
      });
    });

    describe('disabled flag behavior', () => {
      const disabledSnapshot: Snapshot = {
        ...mkSnapshot,
        flags: {
          ...mkSnapshot.flags,
          'feature-b': {
            type: 'BOOLEAN',
            enabled: false,
            defaultValue: true,
            rules: [],
          },
        },
      };

      beforeEach(() => {
        redisClient.get.mockResolvedValue(STORAGE_KEY);
        r2Service.getObject.mockResolvedValue({
          body: Buffer.from(JSON.stringify(disabledSnapshot)),
          checksum: 'abc123',
        });
      });

      it('returns disabled when flag is disabled', async () => {
        const result = await service.evaluate(
          'feature-b',
          mkContext('US'),
          ENV_ID,
        );
        expect(result).toEqual({
          value: false,
          reason: 'disabled',
          ruleId: undefined,
        });
      });
    });
  });
});
