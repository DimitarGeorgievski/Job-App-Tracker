import { beforeEach, describe, expect, it } from '@jest/globals';
import { mockDeep, type DeepMockProxy } from 'jest-mock-extended';
import { type PinoLogger } from 'nestjs-pino';
import { type PrismaService } from 'src/platform/database/prisma.service';
import { type RedisService } from 'src/platform/redis/redis.service';
import { type R2Service } from 'src/platform/storage/r2/r2.service';
import { FlagService } from './flag.service';
import type {
  Environment,
  FeatureFlag,
  FlagEnvironmentConfig,
  Project,
} from 'generated/prisma/client';
import { type BatchUpdateEnvConfigDto } from './dto/batch-update-env-config.dto';

const organizationId = '0197f8c0-1234-7abc-8def-0123456789ab';
const projectId = '0197f8c0-1234-7abc-8def-0123456789ac';

let service: FlagService;
let mockPrismaService: DeepMockProxy<PrismaService>;
let mockR2Service: DeepMockProxy<R2Service>;
let mockRedisService: DeepMockProxy<RedisService>;
let mockLogger: DeepMockProxy<PinoLogger>;

function makeProject(): Project {
  const now = new Date();

  return {
    id: projectId,
    organizationId,
    name: 'Test Project',
    slug: 'test-project',
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}
function makeBatchUpdateDto(
  overrides: Partial<BatchUpdateEnvConfigDto> = {},
): BatchUpdateEnvConfigDto {
  return {
    projectId,
    flagKeys: ['feature-a'],
    updates: [
      {
        environmentId: 'env-1',
        enabled: false,
      },
    ],
    ...overrides,
  };
}

function setupBatchData(
  environments: Environment[],
  flags: FeatureFlag[],
  configs: FlagEnvironmentConfig[],
): void {
  mockPrismaService.environment.findMany.mockResolvedValue(environments);
  mockPrismaService.featureFlag.findMany.mockResolvedValue(flags);
  mockPrismaService.flagEnvironmentConfig.findMany.mockResolvedValue(configs);
}

function makeEnvironment(id: string, key: string, name: string): Environment {
  const now = new Date();

  return {
    id,
    organizationId,
    projectId,
    key,
    name,
    draftRevision: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}
function makeEnvironmentWithRevision(
  environment: Environment,
  draftRevision: number,
): Environment {
  return {
    ...environment,
    draftRevision,
  };
}
function makeFlag(id: string, key: string, name: string): FeatureFlag {
  const now = new Date();

  return {
    id,
    organizationId,
    projectId,
    key,
    name,
    description: null,
    flagType: 'BOOLEAN',
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeConfig(
  id: string,
  flagId: string,
  environmentId: string,
  enabled: boolean,
  defaultValue: boolean,
): FlagEnvironmentConfig {
  const now = new Date();

  return {
    id,
    organizationId,
    projectId,
    flagId,
    environmentId,
    enabled,
    defaultValue,
    createdAt: now,
    updatedAt: now,
  };
}

function setupComparisonData(
  environments: Environment[],
  flags: FeatureFlag[],
  configs: FlagEnvironmentConfig[],
): void {
  mockPrismaService.environment.findMany.mockResolvedValue(environments);
  mockPrismaService.featureFlag.findMany.mockResolvedValue(flags);
  mockPrismaService.flagEnvironmentConfig.findMany.mockResolvedValue(configs);
}

beforeEach(() => {
  mockPrismaService = mockDeep<PrismaService>();
  mockR2Service = mockDeep<R2Service>();
  mockRedisService = mockDeep<RedisService>();
  mockLogger = mockDeep<PinoLogger>();

  mockPrismaService.project.findFirst.mockResolvedValue(makeProject());
  mockPrismaService.$transaction.mockImplementation(async (callback) =>
    callback(mockPrismaService),
  );
  mockPrismaService.organization.findFirst.mockResolvedValue({
    id: organizationId,
    name: 'Test Organization',
    slug: 'test-organization',
    createdAt: new Date(),
    updatedAt: new Date(),
    archivedAt: null,
  });

  service = new FlagService(
    mockPrismaService,
    mockR2Service,
    mockRedisService,
    mockLogger,
  );
});

describe('FlagService — batchUpdateEnvConfig', () => {
  const development = makeEnvironment('env-1', 'development', 'Development');

  const production = makeEnvironment('env-2', 'production', 'Production');

  const flagA = makeFlag('flag-1', 'feature-a', 'Feature A');
  const flagB = makeFlag('flag-2', 'feature-b', 'Feature B');

  it('should update multiple flags across multiple environments', async () => {
    const configs = [
      makeConfig('config-1', flagA.id, development.id, true, false),
      makeConfig('config-2', flagB.id, development.id, true, false),
      makeConfig('config-3', flagA.id, production.id, true, false),
      makeConfig('config-4', flagB.id, production.id, true, false),
    ];

    setupBatchData([development, production], [flagA, flagB], configs);

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update
      .mockResolvedValueOnce(makeEnvironmentWithRevision(development, 1))
      .mockResolvedValueOnce(makeEnvironmentWithRevision(development, 1));

    const dto = makeBatchUpdateDto({
      flagKeys: ['feature-a', 'feature-b'],
      updates: [
        {
          environmentId: development.id,
          enabled: false,
        },
        {
          environmentId: production.id,
          defaultValue: true,
        },
      ],
    });

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      dto,
      'user-1',
    );

    expect(result.projectId).toBe(projectId);
    expect(result.updatedCount).toBe(4);
    expect(result.updatedEnvironments).toHaveLength(2);

    const developmentResult = result.updatedEnvironments.find(
      (environment) => environment.environmentId === development.id,
    );

    const productionResult = result.updatedEnvironments.find(
      (environment) => environment.environmentId === production.id,
    );

    expect(developmentResult?.draftRevision).toBe(1);
    expect(developmentResult?.updatedFlags).toEqual([
      {
        flagKey: 'feature-a',
        changedFields: ['enabled'],
      },
      {
        flagKey: 'feature-b',
        changedFields: ['enabled'],
      },
    ]);

    expect(productionResult?.draftRevision).toBe(1);
    expect(productionResult?.updatedFlags).toEqual([
      {
        flagKey: 'feature-a',
        changedFields: ['defaultValue'],
      },
      {
        flagKey: 'feature-b',
        changedFields: ['defaultValue'],
      },
    ]);

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(4);

    expect(mockPrismaService.environment.update.mock.calls).toHaveLength(2);

    expect(mockPrismaService.auditLog.create.mock.calls).toHaveLength(2);
  });

  it('should update only enabled and preserve defaultValue', async () => {
    setupBatchData(
      [development],
      [flagA],
      [makeConfig('config-1', flagA.id, development.id, true, false)],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update.mockResolvedValue(
      makeEnvironmentWithRevision(development, 1),
    );

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        updates: [
          {
            environmentId: development.id,
            enabled: false,
          },
        ],
      }),
      'user-1',
    );

    expect(result.updatedCount).toBe(1);
    expect(result.updatedEnvironments[0]?.updatedFlags[0]).toEqual({
      flagKey: 'feature-a',
      changedFields: ['enabled'],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls[0]?.[0]
        ?.data,
    ).toEqual({
      enabled: false,
    });
  });

  it('should update only defaultValue and preserve enabled', async () => {
    setupBatchData(
      [development],
      [flagA],
      [makeConfig('config-1', flagA.id, development.id, true, false)],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update.mockResolvedValue(
      makeEnvironmentWithRevision(development, 1),
    );

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        updates: [
          {
            environmentId: development.id,
            defaultValue: true,
          },
        ],
      }),
      'user-1',
    );

    expect(result.updatedCount).toBe(1);
    expect(result.updatedEnvironments[0]?.updatedFlags[0]).toEqual({
      flagKey: 'feature-a',
      changedFields: ['defaultValue'],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls[0]?.[0]
        ?.data,
    ).toEqual({
      defaultValue: true,
    });
  });

  it('should return zero updates when all requested values are unchanged', async () => {
    setupBatchData(
      [development],
      [flagA],
      [makeConfig('config-1', flagA.id, development.id, true, false)],
    );

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        updates: [
          {
            environmentId: development.id,
            enabled: true,
            defaultValue: false,
          },
        ],
      }),
      'user-1',
    );

    expect(result).toEqual({
      projectId,
      updatedCount: 0,
      updatedEnvironments: [],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);

    expect(mockPrismaService.environment.update.mock.calls).toHaveLength(0);
    expect(mockPrismaService.auditLog.create.mock.calls).toHaveLength(0);
  });

  it('should increment draftRevision only once per affected environment', async () => {
    setupBatchData(
      [development],
      [flagA, flagB],
      [
        makeConfig('config-1', flagA.id, development.id, true, false),
        makeConfig('config-2', flagB.id, development.id, true, false),
      ],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update.mockResolvedValue(
      makeEnvironmentWithRevision(development, 1),
    );

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        flagKeys: ['feature-a', 'feature-b'],
        updates: [
          {
            environmentId: development.id,
            enabled: false,
          },
        ],
      }),
      'user-1',
    );

    expect(result.updatedCount).toBe(2);

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(2);

    expect(mockPrismaService.environment.update.mock.calls).toHaveLength(1);

    expect(mockPrismaService.environment.update.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        where: {
          id: development.id,
        },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
      }),
    );
  });

  it('should preserve individual changedFields for each flag', async () => {
    setupBatchData(
      [development],
      [flagA, flagB],
      [
        makeConfig('config-1', flagA.id, development.id, true, false),
        makeConfig('config-2', flagB.id, development.id, true, false),
      ],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update.mockResolvedValue(
      makeEnvironmentWithRevision(development, 1),
    );

    const result = await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        flagKeys: ['feature-a', 'feature-b'],
        updates: [
          {
            environmentId: development.id,
            enabled: false,
            defaultValue: true,
          },
        ],
      }),
      'user-1',
    );

    expect(result.updatedEnvironments[0]?.updatedFlags).toEqual([
      {
        flagKey: 'feature-a',
        changedFields: ['enabled', 'defaultValue'],
      },
      {
        flagKey: 'feature-b',
        changedFields: ['enabled', 'defaultValue'],
      },
    ]);
  });

  it('should reject when a requested flag does not exist', async () => {
    setupBatchData([development], [], []);

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto(),
        'user-1',
      ),
    ).rejects.toThrow('Flags not found');

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should reject when a requested environment does not exist', async () => {
    setupBatchData([], [flagA], []);

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto(),
        'user-1',
      ),
    ).rejects.toThrow('Environments not found');

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should reject an environment belonging to another project', async () => {
    const otherProjectEnvironment = {
      ...development,
      projectId: 'other-project-id',
    };

    setupBatchData([otherProjectEnvironment], [flagA], []);

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto(),
        'user-1',
      ),
    ).rejects.toThrow(
      'Some environments do not belong to the requested project',
    );

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should reject archived environments', async () => {
    const archivedEnvironment = {
      ...development,
      archivedAt: new Date(),
    };

    setupBatchData([archivedEnvironment], [flagA], []);

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto(),
        'user-1',
      ),
    ).rejects.toThrow('Archived environments cannot be updated');

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should reject when a flag/environment configuration is missing', async () => {
    setupBatchData([development], [flagA], []);

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto(),
        'user-1',
      ),
    ).rejects.toThrow('Configuration not found');

    expect(
      mockPrismaService.flagEnvironmentConfig.updateMany.mock.calls,
    ).toHaveLength(0);

    expect(mockPrismaService.environment.update.mock.calls).toHaveLength(0);
    expect(mockPrismaService.auditLog.create.mock.calls).toHaveLength(0);
  });

  it('should reject when the body projectId differs from the requested project', async () => {
    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto({
          projectId: '0197f8c0-1234-7abc-8def-012345678999',
        }),
        'user-1',
      ),
    ).rejects.toThrow('Body projectId does not match query projId');

    expect(mockPrismaService.$transaction.mock.calls).toHaveLength(0);
  });

  it('should write one audit record per affected environment', async () => {
    setupBatchData(
      [development, production],
      [flagA],
      [
        makeConfig('config-1', flagA.id, development.id, true, false),
        makeConfig('config-2', flagA.id, production.id, true, false),
      ],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockResolvedValue({
      count: 1,
    });

    mockPrismaService.environment.update.mockResolvedValue(
      makeEnvironmentWithRevision(development, 1),
    );

    await service.batchUpdateEnvConfig(
      organizationId,
      projectId,
      makeBatchUpdateDto({
        updates: [
          {
            environmentId: development.id,
            enabled: false,
          },
          {
            environmentId: production.id,
            defaultValue: true,
          },
        ],
      }),
      'user-1',
    );

    expect(mockPrismaService.auditLog.create.mock.calls).toHaveLength(2);

    expect(mockPrismaService.auditLog.create.mock.calls).toContainEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId,
          actorUserId: 'user-1',
          action: 'flag.env_config.updated',
          targetId: development.id,
          metadata: expect.objectContaining({
            environmentId: development.id,
            flags: [
              expect.objectContaining({
                flagKey: 'feature-a',
              }),
            ],
          }),
        }),
      }),
    ]);
  });

  it('should reject and stop before revision update when configuration update fails', async () => {
    setupBatchData(
      [development],
      [flagA],
      [makeConfig('config-1', flagA.id, development.id, true, false)],
    );

    mockPrismaService.flagEnvironmentConfig.updateMany.mockRejectedValue(
      new Error('Database update failed'),
    );

    await expect(
      service.batchUpdateEnvConfig(
        organizationId,
        projectId,
        makeBatchUpdateDto({
          updates: [
            {
              environmentId: development.id,
              enabled: false,
            },
          ],
        }),
        'user-1',
      ),
    ).rejects.toThrow('Database update failed');

    expect(mockPrismaService.environment.update.mock.calls).toHaveLength(0);
    expect(mockPrismaService.auditLog.create.mock.calls).toHaveLength(0);
  });
});

describe('FlagService — compareConfigurations', () => {
  const development = makeEnvironment(
    'env-development',
    'development',
    'Development',
  );

  const production = makeEnvironment(
    'env-production',
    'production',
    'Production',
  );

  const flag = makeFlag('flag-1', 'new-checkout', 'New Checkout');

  it('should return configurations when all environments have identical values', async () => {
    const configs = [
      makeConfig('config-1', flag.id, development.id, true, false),
      makeConfig('config-2', flag.id, production.id, true, false),
    ];

    setupComparisonData([development, production], [flag], configs);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result).toEqual({
      projectId,
      comparisonMode: 'across-environments',
      results: [
        {
          flagKey: flag.key,
          flagName: flag.name,
          environments: [
            {
              environmentId: development.id,
              environmentKey: development.key,
              environmentName: development.name,
              configured: true,
              enabled: true,
              defaultValue: false,
            },
            {
              environmentId: production.id,
              environmentKey: production.key,
              environmentName: production.name,
              configured: true,
              enabled: true,
              defaultValue: false,
            },
          ],
        },
      ],
    });
  });

  it('should report different enabled values across environments', async () => {
    const configs = [
      makeConfig('config-1', flag.id, development.id, true, false),
      makeConfig('config-2', flag.id, production.id, false, false),
    ];

    setupComparisonData([development, production], [flag], configs);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.differences?.enabled).toEqual({
      values: {
        development: true,
        production: false,
      },
      note: 'Environments differ on enabled state',
    });

    expect(result.results[0]?.differences?.defaultValue).toBeUndefined();
  });

  it('should report different defaultValue values across environments', async () => {
    const configs = [
      makeConfig('config-1', flag.id, development.id, true, false),
      makeConfig('config-2', flag.id, production.id, true, true),
    ];

    setupComparisonData([development, production], [flag], configs);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.differences?.enabled).toBeUndefined();

    expect(result.results[0]?.differences?.defaultValue).toEqual({
      values: {
        development: false,
        production: true,
      },
      note: 'Environments differ on default value state',
    });
  });

  it('should report both enabled and defaultValue differences', async () => {
    const configs = [
      makeConfig('config-1', flag.id, development.id, true, false),
      makeConfig('config-2', flag.id, production.id, false, true),
    ];

    setupComparisonData([development, production], [flag], configs);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.differences).toEqual({
      enabled: {
        values: {
          development: true,
          production: false,
        },
        note: 'Environments differ on enabled state',
      },
      defaultValue: {
        values: {
          development: false,
          production: true,
        },
        note: 'Environments differ on default value state',
      },
    });
  });

  it('should represent missing configuration explicitly', async () => {
    const configs = [
      makeConfig('config-1', flag.id, development.id, true, false),
    ];

    setupComparisonData([development, production], [flag], configs);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.environments).toEqual([
      {
        environmentId: development.id,
        environmentKey: development.key,
        environmentName: development.name,
        configured: true,
        enabled: true,
        defaultValue: false,
      },
      {
        environmentId: production.id,
        environmentKey: production.key,
        environmentName: production.name,
        configured: false,
      },
    ]);

    expect(result.results[0]?.differences).toBeUndefined();
  });

  it('should not report differences when only one environment is configured', async () => {
    setupComparisonData(
      [development, production],
      [flag],
      [makeConfig('config-1', flag.id, development.id, true, false)],
    );

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.differences).toBeUndefined();
  });

  it('should exclude archived environments through the Prisma query', async () => {
    setupComparisonData(
      [development],
      [flag],
      [makeConfig('config-1', flag.id, development.id, true, false)],
    );

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results[0]?.environments).toHaveLength(1);

    expect(mockPrismaService.environment.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        where: {
          organizationId,
          projectId,
          archivedAt: null,
        },
      }),
    ]);
  });

  it('should exclude archived flags through the Prisma query', async () => {
    setupComparisonData(
      [development],
      [flag],
      [makeConfig('config-1', flag.id, development.id, true, false)],
    );

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results).toHaveLength(1);

    expect(mockPrismaService.featureFlag.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        where: {
          organizationId,
          projectId,
          archivedAt: null,
        },
      }),
    ]);
  });

  it('should return active flags with empty environments when no active environments exist', async () => {
    setupComparisonData([], [flag], []);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result).toEqual({
      projectId,
      comparisonMode: 'across-environments',
      results: [
        {
          flagKey: flag.key,
          flagName: flag.name,
          environments: [],
        },
      ],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.findMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should return empty results when no active flags exist', async () => {
    setupComparisonData([development], [], []);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result).toEqual({
      projectId,
      comparisonMode: 'across-environments',
      results: [],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.findMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should return empty results when neither environments nor flags exist', async () => {
    setupComparisonData([], [], []);

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result).toEqual({
      projectId,
      comparisonMode: 'across-environments',
      results: [],
    });

    expect(
      mockPrismaService.flagEnvironmentConfig.findMany.mock.calls,
    ).toHaveLength(0);
  });

  it('should use deterministic environment and flag ordering', async () => {
    const alphaEnvironment = makeEnvironment('env-alpha', 'alpha', 'Alpha');

    const zetaEnvironment = makeEnvironment('env-zeta', 'zeta', 'Zeta');

    const alphaFlag = makeFlag('flag-alpha', 'alpha-flag', 'Alpha Flag');

    const zetaFlag = makeFlag('flag-zeta', 'zeta-flag', 'Zeta Flag');

    setupComparisonData(
      [alphaEnvironment, zetaEnvironment],
      [alphaFlag, zetaFlag],
      [
        makeConfig('config-1', alphaFlag.id, alphaEnvironment.id, true, false),
        makeConfig('config-2', zetaFlag.id, zetaEnvironment.id, false, true),
      ],
    );

    const result = await service.compareConfigurations(
      organizationId,
      projectId,
    );

    expect(result.results.map((item) => item.flagKey)).toEqual([
      'alpha-flag',
      'zeta-flag',
    ]);

    expect(
      result.results[0]?.environments.map(
        (environment) => environment.environmentKey,
      ),
    ).toEqual(['alpha', 'zeta']);

    expect(mockPrismaService.environment.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        orderBy: [{ key: 'asc' }, { id: 'asc' }],
      }),
    ]);

    expect(mockPrismaService.featureFlag.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        orderBy: [{ key: 'asc' }, { id: 'asc' }],
      }),
    ]);
  });

  it('should scope all database queries to the resolved organization and project', async () => {
    setupComparisonData(
      [development, production],
      [flag],
      [
        makeConfig('config-1', flag.id, development.id, true, false),
        makeConfig('config-2', flag.id, production.id, false, true),
      ],
    );

    await service.compareConfigurations(organizationId, projectId);

    expect(mockPrismaService.project.findFirst.mock.calls).toContainEqual([
      expect.objectContaining({
        where: expect.objectContaining({
          id: projectId,
          archivedAt: null,
          organizationId,
        }),
      }),
    ]);

    expect(mockPrismaService.environment.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        where: {
          organizationId,
          projectId,
          archivedAt: null,
        },
      }),
    ]);

    expect(mockPrismaService.featureFlag.findMany.mock.calls).toContainEqual([
      expect.objectContaining({
        where: {
          organizationId,
          projectId,
          archivedAt: null,
        },
      }),
    ]);

    expect(
      mockPrismaService.flagEnvironmentConfig.findMany.mock.calls,
    ).toContainEqual([
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          projectId,
          environmentId: {
            in: [development.id, production.id],
          },
        }),
      }),
    ]);
  });

  it('should fetch configurations with one bounded query instead of N+1 queries', async () => {
    const secondFlag = makeFlag('flag-2', 'second-flag', 'Second Flag');

    setupComparisonData(
      [development, production],
      [flag, secondFlag],
      [
        makeConfig('config-1', flag.id, development.id, true, false),
        makeConfig('config-2', flag.id, production.id, false, true),
        makeConfig('config-3', secondFlag.id, development.id, true, true),
        makeConfig('config-4', secondFlag.id, production.id, true, true),
      ],
    );

    await service.compareConfigurations(organizationId, projectId);

    expect(
      mockPrismaService.flagEnvironmentConfig.findMany.mock.calls,
    ).toHaveLength(1);
  });

  it('should throw when the requested project does not exist', async () => {
    mockPrismaService.project.findFirst.mockResolvedValue(null);

    await expect(
      service.compareConfigurations(organizationId, projectId),
    ).rejects.toThrow('Project not found');

    expect(mockPrismaService.environment.findMany.mock.calls).toHaveLength(0);

    expect(mockPrismaService.featureFlag.findMany.mock.calls).toHaveLength(0);
  });
});
