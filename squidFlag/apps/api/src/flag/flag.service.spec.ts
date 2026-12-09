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
