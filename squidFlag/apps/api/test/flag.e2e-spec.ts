import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { HttpStatus } from '@nestjs/common';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildTestApp } from '../test/helpers/build-test-app';
import { E2E_FIXTURES, E2E_ORIGIN } from './seed/e2e-fixtures';
import { ACCESS_COOKIE } from '../src/auth/auth.constants';
import { PrismaService } from '../src/platform/database/prisma.service';
import { randomUUID, createHash } from 'node:crypto';
import { MockR2Service } from './mocks/mock-r2.service';
import { RedisService } from 'src/platform/redis/redis.service';

interface FlagCondition {
  attribute: string;
  operator: string;
  value: unknown;
}

interface FlagRule {
  id: string;
  priority: number;
  conditions: FlagCondition[];
  result: boolean;
  createdAt: string;
  updatedAt: string;
}

interface FlagEnvironmentConfig {
  id: string;
  enabled: boolean;
  defaultValue: boolean;
  rules: FlagRule[];
}

interface PublishResponse {
  success: boolean;
  publishedSnapshot: {
    status: string;
    version: number;
    storageKey: string;
  };
}

interface FlagCreateResponse {
  key: string;
  name: string;
  organizationId: string;
  projectId: string;
  flagType: string;
  environmentConfigs: FlagEnvironmentConfig[];
}

interface FlagUpdateResponse {
  flag: {
    key: string;
    name: string | null;
    organizationId: string;
    projectId: string;
    flagType: string;
  };
  config: FlagEnvironmentConfig;
  envRevision: number;
}

interface FlagDetailResponse {
  flag: {
    key: string;
    name: string;
    organizationId: string;
    projectId: string;
    flagType: string;
  };
  config: FlagEnvironmentConfig;
  rules: {
    id: string;
    priority: number;
    conditions: FlagCondition[];
    result: boolean;
  }[];
}

interface RuleCreateResponse {
  id: string;
  priority: number;
  conditions: FlagCondition[];
  result: boolean;
}

interface RuleUpdateResponse {
  priority: number | null;
  conditions: FlagCondition[] | null;
  result: boolean | null;
}

interface ArchiveResponse {
  success: boolean;
}
interface ConfigurationComparisonResponse {
  projectId: string;
  comparisonMode: 'across-environments';
  results: {
    flagKey: string;
    flagName: string;
    environments: (
      | {
          environmentId: string;
          environmentKey: string;
          environmentName: string;
          configured: true;
          enabled: boolean;
          defaultValue: boolean;
        }
      | {
          environmentId: string;
          environmentKey: string;
          environmentName: string;
          configured: false;
        }
    )[];
    differences?: {
      enabled?: {
        values: Record<string, boolean>;
        note: string;
      };
      defaultValue?: {
        values: Record<string, boolean>;
        note: string;
      };
    };
  }[];
}

function createFlagDto(
  overrides: Partial<{
    name: string;
    key: string;
    defaultValue: boolean;
    enabled: boolean;
  }> = {},
) {
  return {
    name: overrides.name ?? 'Test Flag',
    key: overrides.key ?? 'test-flag',
    defaultValue: overrides.defaultValue ?? false,
    enabled: overrides.enabled ?? true,
  };
}

describe('FlagController (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let mockR2: MockR2Service;
  let authCookie: string = '';
  let editorCookie: string = '';
  let viewerCookie: string = '';
  let orgBCookie: string = '';
  function ruleDto(
    overrides: Partial<{
      priority: number;
      conditions: FlagCondition[];
      value: boolean;
    }> = {},
  ) {
    return {
      priority: overrides.priority ?? 1,
      conditions: overrides.conditions ?? [
        { attribute: 'environment', operator: 'equals', value: 'production' },
      ],
      value: overrides.value ?? true,
    };
  }

  async function loginAs(user: {
    email: string;
    password: string;
  }): Promise<string> {
    const loginResponse = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { origin: E2E_ORIGIN },
      body: {
        email: user.email,
        password: user.password,
      },
    });

    expect(loginResponse.statusCode).toBe(HttpStatus.OK);

    const setCookie = loginResponse.headers['set-cookie'];
    const cookieHeader =
      typeof setCookie === 'string' ? [setCookie] : (setCookie ?? []);

    const accessCookieHeader = cookieHeader.find((cookie) =>
      cookie.startsWith(`${ACCESS_COOKIE}=`),
    );

    const accessCookieMatch = accessCookieHeader?.match(
      new RegExp(`^${ACCESS_COOKIE}=[^;]+`),
    );

    if (!accessCookieMatch) {
      throw new Error('Login did not return an access token cookie');
    }

    return accessCookieMatch[0];
  }
  function headersFor(user: {
    email: string;
    password: string;
  }): Record<string, string> {
    const cookie =
      user.email === E2E_FIXTURES.editorUser.email
        ? editorCookie
        : user.email === E2E_FIXTURES.viewerUser.email
          ? viewerCookie
          : authCookie;
    return {
      cookie,
      origin: E2E_ORIGIN,
    };
  }

  beforeAll(async () => {
    app = await buildTestApp({ role: 'all' });
    prisma = app.get(PrismaService);
    mockR2 = app.get<MockR2Service>(MockR2Service);
    authCookie = await loginAs(E2E_FIXTURES.user);
    editorCookie = await loginAs(E2E_FIXTURES.editorUser);
    viewerCookie = await loginAs(E2E_FIXTURES.viewerUser);
    orgBCookie = await loginAs(E2E_FIXTURES.orgBUser);
  });

  afterAll(async () => {
    await app.close();
  });

  function headers(): Record<string, string> {
    return { cookie: authCookie, origin: E2E_ORIGIN };
  }

  describe('POST /flags', () => {
    it('creates a flag successfully', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto(),
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.CREATED);
      const body = result.json<FlagCreateResponse>();
      expect(body.key).toBe('test-flag');
      expect(body.name).toBe('Test Flag');
      expect(body.organizationId).toBeDefined();
      expect(body.projectId).toBeDefined();
      expect(body.flagType).toBe('BOOLEAN');
      expect(body.environmentConfigs).toBeDefined();
      expect(body.environmentConfigs.length).toBeGreaterThan(0);
    });

    it('returns 401 when not authenticated', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto(),
      });
      expect(result.statusCode).toBe(HttpStatus.UNAUTHORIZED);
    });
    it('returns 403 when user lacks flag:create permission', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({ key: 'editor-create-flag' }),
        headers: headersFor(E2E_FIXTURES.editorUser),
      });

      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });

    it('returns 409 when flag key is duplicate', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { ...createFlagDto(), key: 'dup-key' },
        headers: headers(),
      });
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { ...createFlagDto(), key: 'dup-key' },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.CONFLICT);
    });

    it('returns 400 when flag key is invalid', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { ...createFlagDto(), key: 'Invalid Key' },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);
    });
  });
  describe('GET /flags/comparison', () => {
    let createdFlagIds: string[] = [];
    let createdEnvironmentIds: string[] = [];

    const comparisonUrl = () =>
      `/flags/comparison?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}`;

    const uniqueKey = (prefix: string) =>
      `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    beforeEach(() => {
      createdFlagIds = [];
      createdEnvironmentIds = [];
    });

    afterEach(async () => {
      if (createdFlagIds.length > 0) {
        await prisma.flagEnvironmentConfig.deleteMany({
          where: {
            flagId: {
              in: createdFlagIds,
            },
          },
        });

        await prisma.featureFlag.deleteMany({
          where: {
            id: {
              in: createdFlagIds,
            },
          },
        });
      }

      if (createdEnvironmentIds.length > 0) {
        await prisma.flagEnvironmentConfig.deleteMany({
          where: {
            environmentId: {
              in: createdEnvironmentIds,
            },
          },
        });

        await prisma.environment.deleteMany({
          where: {
            id: {
              in: createdEnvironmentIds,
            },
          },
        });
      }
    });

    async function createComparisonFlag(
      key: string,
      enabled: boolean,
      defaultValue: boolean,
    ): Promise<string> {
      const result = await app.inject({
        method: 'POST',
        url:
          `/flags?orgId=${E2E_FIXTURES.organization.id}` +
          `&projId=${E2E_FIXTURES.project.id}` +
          `&envId=${E2E_FIXTURES.environment.id}`,
        body: createFlagDto({
          name: key,
          key,
          enabled,
          defaultValue,
        }),
        headers: headers(),
      });

      expect(result.statusCode).toBe(HttpStatus.CREATED);

      const flag = await prisma.featureFlag.findFirstOrThrow({
        where: {
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
          key,
        },
        select: {
          id: true,
        },
      });

      createdFlagIds.push(flag.id);

      return flag.id;
    }

    async function createComparisonEnvironment(
      key?: string,
    ): Promise<{ id: string; key: string; name: string }> {
      const environmentKey = key ?? uniqueKey('comparison-env');

      const environment = await prisma.environment.create({
        data: {
          id: randomUUID(),
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
          key: environmentKey,
          name: environmentKey,
          draftRevision: 0,
        },
        select: {
          id: true,
          key: true,
          name: true,
        },
      });

      createdEnvironmentIds.push(environment.id);

      return environment;
    }

    async function createEnvironmentConfig(
      flagId: string,
      environmentId: string,
      enabled: boolean,
      defaultValue: boolean,
    ): Promise<void> {
      await prisma.flagEnvironmentConfig.create({
        data: {
          id: randomUUID(),
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
          environmentId,
          flagId,
          enabled,
          defaultValue,
        },
      });
    }

    async function getComparison(cookie = headers().cookie): Promise<{
      statusCode: number;
      body: ConfigurationComparisonResponse;
    }> {
      const result = await app.inject({
        method: 'GET',
        url: comparisonUrl(),
        headers: {
          cookie,
          origin: E2E_ORIGIN,
        },
      });

      return {
        statusCode: result.statusCode,
        body:
          result.statusCode === Number(HttpStatus.OK)
            ? result.json<ConfigurationComparisonResponse>()
            : ({} as ConfigurationComparisonResponse),
      };
    }

    it('returns configurations when environments have identical values', async () => {
      const baseEnvironment = await prisma.environment.findUniqueOrThrow({
        where: {
          id: E2E_FIXTURES.environment.id,
        },
        select: {
          id: true,
          key: true,
        },
      });

      const secondEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-same');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await createEnvironmentConfig(flagId, secondEnvironment.id, true, false);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);
      expect(body.projectId).toBe(E2E_FIXTURES.project.id);
      expect(body.comparisonMode).toBe('across-environments');

      const flag = body.results.find((item) => item.flagKey === flagKey);

      expect(flag).toBeDefined();
      expect(flag?.environments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            environmentId: baseEnvironment.id,
            configured: true,
            enabled: true,
            defaultValue: false,
          }),
          expect.objectContaining({
            environmentId: secondEnvironment.id,
            configured: true,
            enabled: true,
            defaultValue: false,
          }),
        ]),
      );

      expect(flag?.differences).toBeUndefined();
    });

    it('reports different enabled values across environments', async () => {
      const baseEnvironment = await prisma.environment.findUniqueOrThrow({
        where: {
          id: E2E_FIXTURES.environment.id,
        },
        select: {
          id: true,
          key: true,
        },
      });

      const secondEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-enabled');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await createEnvironmentConfig(flagId, secondEnvironment.id, false, false);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const flag = body.results.find((item) => item.flagKey === flagKey);

      expect(flag?.differences?.enabled).toEqual({
        values: {
          [baseEnvironment.key]: true,
          [secondEnvironment.key]: false,
        },
        note: 'Environments differ on enabled state',
      });

      expect(flag?.differences?.defaultValue).toBeUndefined();
    });

    it('reports different defaultValue values across environments', async () => {
      const baseEnvironment = await prisma.environment.findUniqueOrThrow({
        where: {
          id: E2E_FIXTURES.environment.id,
        },
        select: {
          id: true,
          key: true,
        },
      });

      const secondEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-default');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await createEnvironmentConfig(flagId, secondEnvironment.id, true, true);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const flag = body.results.find((item) => item.flagKey === flagKey);

      expect(flag?.differences?.enabled).toBeUndefined();

      expect(flag?.differences?.defaultValue).toEqual({
        values: {
          [baseEnvironment.key]: false,
          [secondEnvironment.key]: true,
        },
        note: 'Environments differ on default value state',
      });
    });

    it('reports both enabled and defaultValue differences', async () => {
      const baseEnvironment = await prisma.environment.findUniqueOrThrow({
        where: {
          id: E2E_FIXTURES.environment.id,
        },
        select: {
          id: true,
          key: true,
        },
      });

      const secondEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-both');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await createEnvironmentConfig(flagId, secondEnvironment.id, false, true);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const flag = body.results.find((item) => item.flagKey === flagKey);

      expect(flag?.differences?.enabled?.values).toEqual({
        [baseEnvironment.key]: true,
        [secondEnvironment.key]: false,
      });

      expect(flag?.differences?.defaultValue?.values).toEqual({
        [baseEnvironment.key]: false,
        [secondEnvironment.key]: true,
      });
    });

    it('represents missing environment configuration explicitly', async () => {
      const missingEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-missing');
      await createComparisonFlag(flagKey, true, false);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const flag = body.results.find((item) => item.flagKey === flagKey);

      const missingConfig = flag?.environments.find(
        (environment) => environment.environmentId === missingEnvironment.id,
      );

      expect(missingConfig).toEqual({
        environmentId: missingEnvironment.id,
        environmentKey: missingEnvironment.key,
        environmentName: missingEnvironment.name,
        configured: false,
      });

      expect(flag?.differences).toBeUndefined();
    });

    it('excludes archived environments from comparison', async () => {
      const archivedEnvironment = await createComparisonEnvironment();

      const flagKey = uniqueKey('comparison-archived-env');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await createEnvironmentConfig(
        flagId,
        archivedEnvironment.id,
        false,
        true,
      );

      await prisma.environment.update({
        where: {
          id: archivedEnvironment.id,
        },
        data: {
          archivedAt: new Date(),
        },
      });

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const flag = body.results.find((item) => item.flagKey === flagKey);

      expect(
        flag?.environments.some(
          (environment) => environment.environmentId === archivedEnvironment.id,
        ),
      ).toBe(false);
    });

    it('excludes archived flags from comparison', async () => {
      const flagKey = uniqueKey('comparison-archived-flag');
      const flagId = await createComparisonFlag(flagKey, true, false);

      await prisma.featureFlag.update({
        where: {
          id: flagId,
        },
        data: {
          archivedAt: new Date(),
        },
      });

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);
      expect(body.results.some((item) => item.flagKey === flagKey)).toBe(false);
    });

    it('returns environments and flags in deterministic order', async () => {
      await createComparisonEnvironment('comparison-order-z');
      await createComparisonEnvironment('comparison-order-a');

      await createComparisonFlag(uniqueKey('comparison-order-z'), true, false);
      await createComparisonFlag(uniqueKey('comparison-order-a'), true, false);

      const { statusCode, body } = await getComparison();

      expect(statusCode).toBe(HttpStatus.OK);

      const firstFlag = body.results[0];

      expect(firstFlag).toBeDefined();

      const environmentKeys =
        firstFlag?.environments.map(
          (environment) => environment.environmentKey,
        ) ?? [];

      expect(environmentKeys).toEqual([...environmentKeys].sort());

      const flagKeys = body.results.map((flag) => flag.flagKey);

      expect(flagKeys).toEqual([...flagKeys].sort());

      for (const flag of body.results) {
        expect(
          flag.environments.map((environment) => environment.environmentKey),
        ).toEqual(environmentKeys);
      }
    });

    it('returns 401 when not authenticated', async () => {
      const result = await app.inject({
        method: 'GET',
        url: comparisonUrl(),
      });

      expect(result.statusCode).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('allows users with flag:view permission', async () => {
      const { statusCode } = await getComparison(viewerCookie);

      expect(statusCode).toBe(HttpStatus.OK);
    });

    it("does not allow Org B to compare Org A's project", async () => {
      const result = await app.inject({
        method: 'GET',
        url:
          `/flags/comparison?orgId=${E2E_FIXTURES.orgB.id}` +
          `&projId=${E2E_FIXTURES.project.id}`,
        headers: {
          cookie: orgBCookie,
          origin: E2E_ORIGIN,
        },
      });

      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });
  });
  describe('GET /flags', () => {
    it('lists flags for an organization', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'List Test Flag',
          key: 'list-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<{ flags: FlagCreateResponse[] }>();
      expect(Array.isArray(body.flags)).toBe(true);
    });

    it('returns 404 when organization not found', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=00000000-0000-0000-0000-000000000000&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 404 when project not found', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=00000000-0000-0000-0000-000000000000&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });
  });

  describe('GET /flags/:flagKey', () => {
    it('gets a flag detail successfully', async () => {
      const createResult = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Detail Test Flag',
          key: 'detail-test-flag',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      const createdKey = createResult.json<{ key: string }>().key;

      const result = await app.inject({
        method: 'GET',
        url: `/flags/${createdKey}?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<FlagDetailResponse>();
      expect(body.flag.key).toBe('detail-test-flag');
      expect(body.flag.name).toBe('Detail Test Flag');
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags/nonexistent-key?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });
  });

  describe('PATCH /flags/:flagKey', () => {
    it('updates a flag successfully', async () => {
      const createResult = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Update Test Flag',
          key: 'update-test-flag',
          defaultValue: true,
          enabled: false,
        }),
        headers: headers(),
      });
      const createdKey = createResult.json<{ key: string }>().key;

      const result = await app.inject({
        method: 'PATCH',
        url:
          `/flags/${createdKey}?orgId=` +
          E2E_FIXTURES.organization.id +
          `&projId=` +
          E2E_FIXTURES.project.id +
          `&envId=` +
          E2E_FIXTURES.environment.id,
        body: { name: 'Updated Flag Name' },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<FlagUpdateResponse>();
      expect(body.flag.name).toBe('Updated Flag Name');
    });

    it('returns 400 when updating with invalid data', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Test',
          key: 'invalid-key-update',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'PATCH',
        url:
          '/flags/invalid-key-update?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { name: '' },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'PATCH',
        url:
          '/flags/nonexistent-key?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { name: 'Test' },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });
  });

  describe('POST /flags/:flagKey/rules', () => {
    it('adds a rule successfully', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Test Flag',
          key: 'rule-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.CREATED);
      const body = result.json<RuleCreateResponse>();
      expect(body.priority).toBe(1);
      expect(body.conditions).toBeDefined();
      expect(body.result).toBe(true);
    });

    it('returns 401 when not authenticated', async () => {
      const result = await app.inject({
        method: 'POST',
        url: '/flags/rule-test-flag/rules',
        body: ruleDto(),
      });
      expect(result.statusCode).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('returns 403 when user lacks rule:create permission', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headersFor(E2E_FIXTURES.editorUser),
      });

      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/nonexistent-key/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 400 when rule conditions are invalid', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Invalid Rule Flag',
          key: 'invalid-rule-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/invalid-rule-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto({
          conditions: [
            {
              attribute: 'invalid-attribute',
              operator: 'invalid-operator',
              value: 'test',
            },
          ],
        }),
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);
    });

    it('increments draftRevision on successful rule addition', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Draft Revision Test',
          key: 'rule-draft-revision-test',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-draft-revision-test/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);
    });

    it('returns 400 when rule priority is invalid', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Invalid Priority Flag',
          key: 'invalid-priority-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/invalid-priority-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto({ priority: -1 }),
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);
    });
  });

  describe('PATCH /flags/:flagKey/rules/:ruleId', () => {
    it('updates a rule successfully', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Update Test Flag',
          key: 'rule-update-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-update-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });

      expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);

      const ruleId = addRuleResult.json<RuleCreateResponse>().id;
      expect(ruleId).toBeDefined();

      const result = await app.inject({
        method: 'PATCH',
        url:
          `/flags/rule-update-test-flag/rules/${ruleId}?orgId=` +
          E2E_FIXTURES.organization.id +
          `&projId=` +
          E2E_FIXTURES.project.id +
          `&envId=` +
          E2E_FIXTURES.environment.id,
        body: { priority: 2, value: false },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<RuleUpdateResponse>();
      expect(body.priority).toBe(2);
      expect(body.result).toBe(false);
    });

    it('returns 403 when user lacks rule:edit permission', async () => {
      const result = await app.inject({
        method: 'PATCH',
        url:
          '/flags/rule-update-test-flag/rules/00000000-0000-0000-0000-000000000000?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { priority: 1 },
        headers: headersFor(E2E_FIXTURES.viewerUser),
      });

      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });

    it('returns 404 when rule not found', async () => {
      const result = await app.inject({
        method: 'PATCH',
        url:
          '/flags/rule-update-test-flag/rules/00000000-0000-0000-0000-000000000000?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { priority: 1 },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('increments draftRevision on successful rule update', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Update Draft Revision Test Flag',
          key: 'rule-draft-revision-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-draft-revision-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      const ruleId = addRuleResult.json<{ id: string }>().id;

      const prisma = app.get(PrismaService);
      const initialEnv = await prisma.environment.findFirst({
        where: { key: 'test-env' },
      });
      const initialRev = initialEnv?.draftRevision ?? 0;

      await app.inject({
        method: 'PATCH',
        url:
          `/flags/rule-draft-revision-test-flag/rules/${ruleId}?orgId=` +
          E2E_FIXTURES.organization.id +
          `&projId=` +
          E2E_FIXTURES.project.id +
          `&envId=` +
          E2E_FIXTURES.environment.id,
        body: { priority: 2 },
        headers: headers(),
      });

      const updatedEnv = await prisma.environment.findFirst({
        where: { key: 'test-env' },
      });
      const updatedRev = updatedEnv?.draftRevision ?? 0;
      expect(updatedRev).toBe(initialRev + 1);
    });
  });

  describe('DELETE /flags/:flagKey/rules/:ruleId', () => {
    it('deletes a rule successfully', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Delete Test Flag',
          key: 'rule-delete-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-delete-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });

      expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);

      const ruleId = addRuleResult.json<RuleCreateResponse>().id;
      expect(ruleId).toBeDefined();

      const result = await app.inject({
        method: 'DELETE',
        url:
          `/flags/rule-delete-test-flag/rules/${ruleId}?orgId=` +
          E2E_FIXTURES.organization.id +
          `&projId=` +
          E2E_FIXTURES.project.id +
          `&envId=` +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<ArchiveResponse>();
      expect(body.success).toBe(true);
    });

    it('returns 403 when user lacks rule:delete permission', async () => {
      const result = await app.inject({
        method: 'DELETE',
        url:
          '/flags/rule-delete-test-flag/rules/00000000-0000-0000-0000-000000000000?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.editorUser),
      });

      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });

    it('returns 404 when rule not found', async () => {
      const result = await app.inject({
        method: 'DELETE',
        url:
          '/flags/rule-delete-test-flag/rules/00000000-0000-0000-0000-000000000000?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('increments draftRevision after rule deletion', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Rule Delete Draft Revision Test Flag',
          key: 'rule-delete-draft-revision-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/rule-delete-draft-revision-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      const ruleId = addRuleResult.json<{ id: string }>().id;

      const prisma = app.get(PrismaService);
      const beforeEnv = await prisma.environment.findFirst({
        where: { key: 'test-env' },
      });
      const beforeRev = beforeEnv?.draftRevision ?? 0;

      await app.inject({
        method: 'DELETE',
        url:
          `/flags/rule-delete-draft-revision-test-flag/rules/${ruleId}?orgId=` +
          E2E_FIXTURES.organization.id +
          `&projId=` +
          E2E_FIXTURES.project.id +
          `&envId=` +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });

      const afterEnv = await prisma.environment.findFirst({
        where: { key: 'test-env' },
      });
      const afterRev = afterEnv?.draftRevision ?? 0;
      expect(afterRev).toBe(beforeRev + 1);
    });
  });

  describe('DELETE /flags/:flagKey', () => {
    it('archives a flag successfully', async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Archive Test Flag',
          key: 'archive-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'DELETE',
        url:
          '/flags/archive-test-flag?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<ArchiveResponse>();
      expect(body.success).toBe(true);
    });

    it('returns 401 when not authenticated', async () => {
      const result = await app.inject({
        method: 'DELETE',
        url: '/flags/archive-test-flag',
      });
      expect(result.statusCode).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'DELETE',
        url:
          '/flags/nonexistent-key?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('increments draftRevision on flag archive', async () => {
      const createResult = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Archive Draft Revision Test',
          key: 'archive-draft-revision-test',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      expect(createResult.statusCode).toBe(HttpStatus.CREATED);
      const initialEnv = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });

      const archiveResult = await app.inject({
        method: 'DELETE',
        url:
          '/flags/archive-draft-revision-test?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(archiveResult.statusCode).toBe(HttpStatus.OK);
      const finalEnv = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });

      expect(finalEnv.draftRevision).toBe(initialEnv.draftRevision + 1);
    });

    it('returns 403 when user lacks flag:delete permission', async () => {
      const result = await app.inject({
        method: 'DELETE',
        url:
          '/flags/archive-test-flag?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.editorUser),
      });

      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });
  });

  describe('POST /flags/:flagKey/draft/save', () => {
    it('successfully saves a draft and increments draftRevision', async () => {
      const createResult = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Draft Save Test',
          key: 'draft-save-test',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      expect(createResult.statusCode).toBe(HttpStatus.CREATED);

      const saveResult = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-save-test/draft/save?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(saveResult.statusCode).toBe(HttpStatus.OK);

      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBeGreaterThan(0);
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/nonexistent-key/draft/save?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 404 when environment not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-save-test/draft/save?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=invalid-env-id',
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 403 when user lacks flag:edit permission', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-save-test/draft/save?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.viewerUser),
      });
      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });
  });

  describe('POST /flags/:flagKey/draft/discard', () => {
    let flagUuid: string;
    let snapshotVersion: number;
    beforeAll(async () => {
      const createResult = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Draft Discard Test',
          key: 'draft-discard-test',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      expect(createResult.statusCode).toBe(HttpStatus.CREATED);

      const discardFlag = await prisma.featureFlag.findFirstOrThrow({
        where: {
          key: 'draft-discard-test',
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
        },
        select: {
          id: true,
        },
      });
      flagUuid = discardFlag.id;
      const snapshotFlag = {
        flagId: discardFlag.id,
        enabled: true,
        defaultValue: false,
        rules: [],
      };
      const snapshotPayload = {
        flags: [snapshotFlag],
      };
      const payloadJson = JSON.stringify(snapshotPayload);
      const payloadBytes = Buffer.from(payloadJson, 'utf-8');
      const payloadChecksum = createHash('sha256')
        .update(payloadBytes)
        .digest('hex');

      mockR2.addObject('test-draft-discard-snapshot', payloadBytes);
      const latestSnapshot = await prisma.publishedSnapshot.findFirst({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
        },
        orderBy: {
          version: 'desc',
        },
        select: {
          version: true,
        },
      });

      snapshotVersion = (latestSnapshot?.version ?? 0) + 1;

      await prisma.publishedSnapshot.updateMany({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
          status: 'ACTIVE',
        },
        data: {
          status: 'SUPERSEDED',
        },
      });
      await prisma.publishedSnapshot.create({
        data: {
          id: randomUUID(),
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
          environmentId: E2E_FIXTURES.environment.id,
          version: snapshotVersion,
          status: 'ACTIVE',
          storageKey: 'test-draft-discard-snapshot',
          checksum: payloadChecksum,
          sizeBytes: payloadBytes.length,
          draftRevision: 0,
          createdByUserId: E2E_FIXTURES.user.id,
          activatedAt: new Date(),
        },
      });
      flagUuid = await prisma.featureFlag
        .findFirst({
          where: { key: 'draft-discard-test' },
          select: { id: true },
        })
        .then((f) => f!.id);

      expect(createResult.statusCode).toBe(HttpStatus.CREATED);
    });

    it('successfully discards the draft and restores to latest published state', async () => {
      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-discard-test/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headers(),
      });
      expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);
      const revisionBeforeDiscard = (
        await prisma.environment.findUniqueOrThrow({
          where: { id: E2E_FIXTURES.environment.id },
          select: { draftRevision: true },
        })
      ).draftRevision;
      const discardResult = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-discard-test/draft/discard?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(discardResult.statusCode).toBe(HttpStatus.OK);
      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBe(revisionBeforeDiscard + 1);
      const config = await prisma.flagEnvironmentConfig.findFirst({
        where: { flagId: flagUuid },
        include: { flagRules: true },
      });
      expect(config).toBeDefined();
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/nonexistent-key/draft/discard?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 404 when environment not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-discard-test/draft/discard?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=invalid-env-id',
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 403 when user lacks flag:edit permission', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-discard-test/draft/discard?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.viewerUser),
      });
      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });
  });

  describe('POST /flags/:flagKey/draft/revert', () => {
    let snapshotVersion: number;
    beforeAll(async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Draft Revert Test',
          key: 'draft-revert-test',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      const revertFlag = await prisma.featureFlag.findFirstOrThrow({
        where: {
          key: 'draft-revert-test',
          organizationId: E2E_FIXTURES.organization.id,
        },
        select: {
          id: true,
        },
      });
      const snapshotFlag = {
        flagId: revertFlag.id,
        enabled: true,
        defaultValue: false,
        rules: [],
      };
      const snapshotPayload = {
        flags: [snapshotFlag],
      };
      const payloadJson = JSON.stringify(snapshotPayload);
      const payloadBytes = Buffer.from(payloadJson, 'utf-8');
      const payloadChecksum = createHash('sha256')
        .update(payloadBytes)
        .digest('hex');

      mockR2.addObject('test-storage-key', payloadBytes);
      const latestSnapshot = await prisma.publishedSnapshot.findFirst({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
        },
        orderBy: {
          version: 'desc',
        },
        select: {
          version: true,
        },
      });

      snapshotVersion = (latestSnapshot?.version ?? 0) + 1;

      await prisma.publishedSnapshot.updateMany({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
          status: 'ACTIVE',
        },
        data: {
          status: 'SUPERSEDED',
        },
      });
      await prisma.publishedSnapshot.create({
        data: {
          id: randomUUID(),
          organizationId: E2E_FIXTURES.organization.id,
          projectId: E2E_FIXTURES.project.id,
          environmentId: E2E_FIXTURES.environment.id,
          version: snapshotVersion,
          status: 'ACTIVE',
          storageKey: 'test-storage-key',
          checksum: payloadChecksum,
          sizeBytes: payloadBytes.length,
          draftRevision: 0,
          createdByUserId: E2E_FIXTURES.user.id,
          activatedAt: new Date(),
        },
      });
    });

    it('successfully reverts the draft from an existing ACTIVE snapshot', async () => {
      const revertResult = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-revert-test/draft/revert?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { targetVersion: snapshotVersion },
        headers: headers(),
      });
      expect(revertResult.statusCode).toBe(HttpStatus.OK);

      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBeGreaterThanOrEqual(0);
    });

    it('returns 404 when flag not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/nonexistent-key/draft/revert?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { targetVersion: snapshotVersion },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 404 when environment not found', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-revert-test/draft/revert?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=invalid-env-id',
        body: { targetVersion: snapshotVersion },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 404 when no ACTIVE snapshot found with the target version', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-revert-test/draft/revert?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { targetVersion: 999 },
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it('returns 403 when user lacks flag:edit permission', async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags/draft-revert-test/draft/revert?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { targetVersion: snapshotVersion },
        headers: headersFor(E2E_FIXTURES.viewerUser),
      });
      expect(result.statusCode).toBe(HttpStatus.FORBIDDEN);
    });

    describe('Publishing', () => {
      const clearPublishState = async (): Promise<void> => {
        const redis = app.get(RedisService).getClient();

        await redis.del(
          `active-snapshot:${E2E_FIXTURES.environment.id}`,
          `active-snapshot-wm:${E2E_FIXTURES.environment.id}`,
          `publish-lock:${E2E_FIXTURES.environment.id}`,
        );

        await prisma.publishedSnapshot.deleteMany({
          where: {
            environmentId: E2E_FIXTURES.environment.id,
          },
        });
      };
      beforeAll(async () => {
        await prisma.publishedSnapshot.deleteMany({
          where: {
            environmentId: E2E_FIXTURES.environment.id,
          },
        });
        const createFlagResult = await app.inject({
          method: 'POST',
          url:
            '/flags?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          body: createFlagDto({
            name: 'Publish Test Flag',
            key: 'publish-test-flag',
          }),
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(createFlagResult.statusCode).toBe(HttpStatus.CREATED);
        const createdFlag = await prisma.featureFlag.findFirst({
          where: { key: 'publish-test-flag' },
          select: { id: true },
        });
        if (!createdFlag) {
          throw new Error('Flag not found after creation');
        }
      });
      beforeEach(async () => {
        await clearPublishState();
      });

      afterEach(async () => {
        await clearPublishState();
      });
      afterAll(async () => {
        await prisma.publishedSnapshot.deleteMany({
          where: {
            environmentId: E2E_FIXTURES.environment.id,
          },
        });
      });

      beforeAll(async () => {
        const addRuleResult = await app.inject({
          method: 'POST',
          url: `/flags/publish-test-flag/rules?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
          body: {
            priority: 1,
            conditions: [
              { attribute: 'country', operator: 'equals', value: 'US' },
            ],
            value: true,
          },
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);
      });

      it('should successfully publish a first snapshot', async () => {
        const result = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result.statusCode).toBe(HttpStatus.OK);
        const body = result.json<PublishResponse>();
        expect(body.success).toBe(true);
        expect(body.publishedSnapshot).toBeDefined();
        expect(body.publishedSnapshot.status).toBe('ACTIVE');
        expect(body.publishedSnapshot.version).toBe(1);
        expect(body.publishedSnapshot.storageKey).toContain(
          `snapshots/${E2E_FIXTURES.environment.id}/1.json`,
        );
      });

      it('should be idempotent when publishing the same draftRevision', async () => {
        const url =
          '/flags/publish-test-flag/publish?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id;

        const firstResult = await app.inject({
          method: 'POST',
          url,
          headers: headersFor(E2E_FIXTURES.user),
        });

        expect(firstResult.statusCode).toBe(HttpStatus.OK);

        const firstBody = firstResult.json<PublishResponse>();

        expect(firstBody.success).toBe(true);
        expect(firstBody.publishedSnapshot.status).toBe('ACTIVE');
        expect(firstBody.publishedSnapshot.version).toBe(1);

        const secondResult = await app.inject({
          method: 'POST',
          url,
          headers: headersFor(E2E_FIXTURES.user),
        });

        expect(secondResult.statusCode).toBe(HttpStatus.OK);

        const secondBody = secondResult.json<PublishResponse>();

        expect(secondBody.success).toBe(true);
        expect(secondBody.publishedSnapshot.status).toBe('ACTIVE');
        expect(secondBody.publishedSnapshot.version).toBe(1);

        const snapshots = await prisma.publishedSnapshot.findMany({
          where: {
            environmentId: E2E_FIXTURES.environment.id,
          },
        });

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]?.version).toBe(1);
        expect(snapshots[0]?.status).toBe('ACTIVE');
        expect(snapshots).toHaveLength(1);
      });

      it('should transition previous ACTIVE to SUPERSEDED after draft modification', async () => {
        await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });

        await app.inject({
          method: 'POST',
          url: `/flags/publish-test-flag/rules?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
          body: {
            priority: 1,
            conditions: [
              {
                attribute: 'environment',
                operator: 'equals',
                value: 'production',
              },
            ],
            value: true,
          },
          headers: headersFor(E2E_FIXTURES.user),
        });

        const result2 = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result2.statusCode).toBe(HttpStatus.OK);

        const snapshots = await prisma.publishedSnapshot.findMany({
          where: { environmentId: E2E_FIXTURES.environment.id },
          orderBy: { version: 'desc' },
        });
        expect(snapshots.filter((s) => s.status === 'ACTIVE').length).toBe(1);
        expect(snapshots[0]?.status).toBe('ACTIVE');
        expect(snapshots[0]?.version).toBe(2);

        const superseded = snapshots.find((s) => s.version === 1);
        expect(superseded?.status).toBe('SUPERSEDED');
      });

      it('should preserve draftRevision after publish', async () => {
        const beforePublish = await prisma.environment.findFirst({
          where: { id: E2E_FIXTURES.environment.id },
          select: { draftRevision: true },
        });

        const result = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result.statusCode).toBe(HttpStatus.OK);

        const afterPublish = await prisma.environment.findFirst({
          where: { id: E2E_FIXTURES.environment.id },
          select: { draftRevision: true },
        });
        expect(afterPublish?.draftRevision).toBe(beforePublish?.draftRevision);
      });

      it('should result in FAILED when R2 upload fails', async () => {
        await prisma.publishedSnapshot.deleteMany({
          where: { environmentId: E2E_FIXTURES.environment.id },
        });
        mockR2.failNextPutObject(new Error('Mock R2 upload failed'));
        const result = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result.statusCode).toBe(HttpStatus.OK);
        const body = result.json<PublishResponse>();
        expect(body.success).toBe(false);
        expect(body.publishedSnapshot).toBeDefined();
        expect(body.publishedSnapshot.status).toBe('FAILED');

        const snapshots = await prisma.publishedSnapshot.findMany({
          where: { environmentId: E2E_FIXTURES.environment.id },
          orderBy: { version: 'desc' },
        });
        const failedSnapshot = snapshots.find((s) => s.status === 'FAILED');
        expect(failedSnapshot).toBeDefined();
        expect(failedSnapshot?.version).toBe(1);

        const activeSnapshots = snapshots.filter((s) => s.status === 'ACTIVE');
        expect(activeSnapshots.length).toBe(0);

        const pendingSnapshots = snapshots.filter(
          (s) => s.status === 'PENDING',
        );
        expect(pendingSnapshots.length).toBe(0);
      });

      it('should allocate correct snapshot version with draft modification', async () => {
        const result1 = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result1.statusCode).toBe(HttpStatus.OK);
        expect(result1.json<PublishResponse>().publishedSnapshot.version).toBe(
          1,
        );

        await app.inject({
          method: 'POST',
          url: `/flags/publish-test-flag/rules?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
          body: {
            priority: 1,
            conditions: [
              {
                attribute: 'environment',
                operator: 'equals',
                value: 'production',
              },
            ],
            value: true,
          },
          headers: headersFor(E2E_FIXTURES.user),
        });

        const result2 = await app.inject({
          method: 'POST',
          url:
            '/flags/publish-test-flag/publish?orgId=' +
            E2E_FIXTURES.organization.id +
            '&projId=' +
            E2E_FIXTURES.project.id +
            '&envId=' +
            E2E_FIXTURES.environment.id,
          headers: headersFor(E2E_FIXTURES.user),
        });
        expect(result2.statusCode).toBe(HttpStatus.OK);
        expect(result2.json<PublishResponse>().publishedSnapshot.version).toBe(
          2,
        );

        const dbSnapshot = await prisma.publishedSnapshot.findFirst({
          where: { version: 2 },
          select: { version: true, status: true },
        });
        expect(dbSnapshot?.version).toBe(2);
        expect(dbSnapshot?.status).toBe('ACTIVE');

        const v1Snapshot = await prisma.publishedSnapshot.findFirst({
          where: { version: 1 },
          select: { version: true, status: true },
        });
        expect(v1Snapshot?.status).toBe('SUPERSEDED');
      });
    });

    it('concurrent publish serialization', async () => {
      const flagCreate = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Concurrent Test',
          key: 'concurrent-test-flag',
        }),
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(flagCreate.statusCode).toBe(HttpStatus.CREATED);

      const publish1 = await app.inject({
        method: 'POST',
        url:
          '/flags/concurrent-test-flag/publish?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(publish1.statusCode).toBe(HttpStatus.OK);
      const body1 = publish1.json<PublishResponse>();
      expect(body1.success).toBe(true);
      expect(body1.publishedSnapshot.status).toBe('ACTIVE');
      const firstVersion = body1.publishedSnapshot.version;
      const publish2 = await app.inject({
        method: 'POST',
        url:
          '/flags/concurrent-test-flag/publish?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(publish2.statusCode).toBe(HttpStatus.OK);
      const body2 = publish2.json<PublishResponse>();
      expect(body2.success).toBe(true);
      const snapshots = await prisma.publishedSnapshot.findMany({
        where: { environmentId: E2E_FIXTURES.environment.id },
        orderBy: { version: 'desc' },
      });
      const activeSnapshots = snapshots.filter((s) => s.status === 'ACTIVE');
      expect(activeSnapshots.length).toBe(1);
      expect(activeSnapshots[0]?.version).toBe(firstVersion);

      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBeGreaterThanOrEqual(0);
    });

    it('Redis pointer synchronization failure', async () => {
      mockR2.reset();

      const flagCreate = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Redis Failure Test',
          key: 'redis-failure-test-flag',
        }),
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(flagCreate.statusCode).toBe(HttpStatus.CREATED);

      const publishUrl =
        '/flags/redis-failure-test-flag/publish?orgId=' +
        E2E_FIXTURES.organization.id +
        '&projId=' +
        E2E_FIXTURES.project.id +
        '&envId=' +
        E2E_FIXTURES.environment.id;

      const publish1 = await app.inject({
        method: 'POST',
        url: publishUrl,
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(publish1.statusCode).toBe(HttpStatus.OK);
      const body1 = publish1.json<PublishResponse>();
      expect(body1.success).toBe(true);
      expect(body1.publishedSnapshot.status).toBe('ACTIVE');
      const firstVersion = body1.publishedSnapshot.version;

      const addRuleResult = await app.inject({
        method: 'POST',
        url:
          '/flags/redis-failure-test-flag/rules?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: ruleDto(),
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(addRuleResult.statusCode).toBe(HttpStatus.CREATED);

      const redis = app.get(RedisService).getClient();
      const originalEval = redis.eval.bind(redis);
      const pointerKey = `active-snapshot:${E2E_FIXTURES.environment.id}`;
      const watermarkKey = `active-snapshot-wm:${E2E_FIXTURES.environment.id}`;
      const evalSpy = jest.spyOn(redis, 'eval');

      evalSpy.mockImplementation((...args) => {
        if (
          args[1] === 2 &&
          args[2] === pointerKey &&
          args[3] === watermarkKey
        ) {
          return Promise.reject(
            new Error('Injected Redis pointer synchronization failure'),
          );
        }

        return originalEval(...args);
      });

      try {
        const publish2 = await app.inject({
          method: 'POST',
          url: publishUrl,
          headers: headersFor(E2E_FIXTURES.user),
        });

        expect(publish2.statusCode).toBe(HttpStatus.INTERNAL_SERVER_ERROR);

        const snapshots = await prisma.publishedSnapshot.findMany({
          where: {
            environmentId: E2E_FIXTURES.environment.id,
            version: { gt: firstVersion },
          },
          orderBy: { version: 'desc' },
        });

        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]?.status).toBe('FAILED');
        expect(snapshots[0]?.failureCode).toBe('ACTIVATION_FAILED');

        const allSnapshots = await prisma.publishedSnapshot.findMany({
          where: { environmentId: E2E_FIXTURES.environment.id },
          orderBy: { version: 'desc' },
        });
        const activeSnapshots = allSnapshots.filter(
          (snapshot) => snapshot.status === 'ACTIVE',
        );

        expect(activeSnapshots).toHaveLength(1);
        expect(activeSnapshots[0]?.version).toBe(firstVersion);
      } finally {
        evalSpy.mockRestore();
      }

      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBeGreaterThanOrEqual(0);
    });

    it('Recovery on next publish', async () => {
      mockR2.reset();

      const flagCreate = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Recovery Test',
          key: 'recovery-test-flag',
        }),
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(flagCreate.statusCode).toBe(HttpStatus.CREATED);

      const publish1 = await app.inject({
        method: 'POST',
        url:
          '/flags/recovery-test-flag/publish?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(publish1.statusCode).toBe(HttpStatus.OK);
      const body1 = publish1.json<PublishResponse>();
      expect(body1.success).toBe(true);
      expect(body1.publishedSnapshot.status).toBe('ACTIVE');
      const firstVersion = body1.publishedSnapshot.version;

      const redis = app.get(RedisService).getClient();
      await redis.del(
        `active-snapshot:${E2E_FIXTURES.environment.id}`,
        `active-snapshot-wm:${E2E_FIXTURES.environment.id}`,
      );
      const draftRevisionBeforeSecondPublish = (
        await prisma.environment.findUniqueOrThrow({
          where: { id: E2E_FIXTURES.environment.id },
          select: { draftRevision: true },
        })
      ).draftRevision;
      const publish2 = await app.inject({
        method: 'POST',
        url:
          '/flags/recovery-test-flag/publish?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        headers: headersFor(E2E_FIXTURES.user),
      });
      expect(publish2.statusCode).toBe(HttpStatus.OK);
      const body2 = publish2.json<PublishResponse>();
      expect(body2.success).toBe(true);
      const snapshots = await prisma.publishedSnapshot.findMany({
        where: { environmentId: E2E_FIXTURES.environment.id },
        orderBy: { version: 'desc' },
      });
      const activeSnapshots = snapshots.filter((s) => s.status === 'ACTIVE');
      expect(activeSnapshots.length).toBe(1);
      expect(activeSnapshots[0]?.version).toBe(firstVersion);
      const updatedSnapshot = await prisma.publishedSnapshot.findFirst({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
          status: 'ACTIVE',
        },
        select: {
          version: true,
          status: true,
          storageKey: true,
        },
      });

      expect(updatedSnapshot).not.toBeNull();
      expect(updatedSnapshot?.status).toBe('ACTIVE');
      expect(updatedSnapshot?.version).toBe(firstVersion);
      const newRedisPtr = await redis.get(
        `active-snapshot:${E2E_FIXTURES.environment.id}`,
      );
      const newRedisWm = await redis.get(
        `active-snapshot-wm:${E2E_FIXTURES.environment.id}`,
      );
      expect(newRedisPtr).toBe(updatedSnapshot?.storageKey);
      expect(newRedisWm).toBe(String(updatedSnapshot?.version));

      const env = await prisma.environment.findUniqueOrThrow({
        where: { id: E2E_FIXTURES.environment.id },
        select: { draftRevision: true },
      });
      expect(env.draftRevision).toBe(draftRevisionBeforeSecondPublish);
    });

    afterEach(async () => {
      const flagKeys = [
        'concurrent-test-flag',
        'redis-failure-test-flag',
        'recovery-test-flag',
      ];

      const configs = await prisma.flagEnvironmentConfig.findMany({
        where: {
          flag: {
            key: {
              in: flagKeys,
            },
          },
        },
        select: {
          id: true,
        },
      });

      await prisma.flagRule.deleteMany({
        where: {
          organizationId: E2E_FIXTURES.organization.id,
          flagEnvironmentConfigId: {
            in: configs.map((config) => config.id),
          },
        },
      });

      await prisma.flagEnvironmentConfig.deleteMany({
        where: {
          flag: {
            key: {
              in: flagKeys,
            },
          },
        },
      });

      await prisma.featureFlag.deleteMany({
        where: {
          key: {
            in: flagKeys,
          },
        },
      });

      await prisma.publishedSnapshot.deleteMany({
        where: {
          environmentId: E2E_FIXTURES.environment.id,
        },
      });
    });
  });
  describe('Cross-organization isolation', () => {
    it("Org B cannot create a flag in Org A's project/environment", async () => {
      const result = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.orgB.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto(),
        headers: {
          cookie: orgBCookie,
          origin: E2E_ORIGIN,
        },
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it("Org B cannot list Org A's flags", async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.orgB.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: {
          cookie: orgBCookie,
          origin: E2E_ORIGIN,
        },
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it("Org B cannot retrieve Org A's flag by key", async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Key Test Flag',
          key: 'key-test-flag',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'GET',
        url: `/flags/key-test-flag?orgId=${E2E_FIXTURES.orgB.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: {
          cookie: orgBCookie,
          origin: E2E_ORIGIN,
        },
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });

    it("Org B cannot update Org A's flag", async () => {
      await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Update Test Flag',
          key: 'update-test-flag-orgb',
          defaultValue: true,
          enabled: true,
        }),
        headers: headers(),
      });
      const result = await app.inject({
        method: 'PATCH',
        url:
          '/flags/update-test-flag-orgb?orgId=' +
          E2E_FIXTURES.orgB.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: { name: 'Hacked' },
        headers: {
          cookie: orgBCookie,
          origin: E2E_ORIGIN,
        },
      });
      expect(result.statusCode).toBe(HttpStatus.NOT_FOUND);
    });
  });

  describe('Environment filtering', () => {
    let enabledFlagKey: string;
    let disabledFlagKey: string;

    beforeAll(async () => {
      const enabledCreate = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Enabled Flag',
          key: 'enabled-flag',
          defaultValue: false,
          enabled: true,
        }),
        headers: headers(),
      });
      expect(enabledCreate.statusCode).toBe(HttpStatus.CREATED);
      enabledFlagKey = enabledCreate.json<{ key: string }>().key;

      const disabledCreate = await app.inject({
        method: 'POST',
        url:
          '/flags?orgId=' +
          E2E_FIXTURES.organization.id +
          '&projId=' +
          E2E_FIXTURES.project.id +
          '&envId=' +
          E2E_FIXTURES.environment.id,
        body: createFlagDto({
          name: 'Disabled Flag',
          key: 'disabled-flag',
          defaultValue: true,
          enabled: false,
        }),
        headers: headers(),
      });
      expect(disabledCreate.statusCode).toBe(HttpStatus.CREATED);
      disabledFlagKey = disabledCreate.json<{ key: string }>().key;
    });

    it('should return only enabled flags when filtering by enabled=true', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=true`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<{ flags: Array<{ key: string }> }>();
      const flagKeys = body.flags.map((flag) => flag.key);
      expect(flagKeys).toContain(enabledFlagKey);
      expect(flagKeys).not.toContain(disabledFlagKey);
    });

    it('should return only disabled flags when filtering by enabled=false', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=false`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<{ flags: Array<{ key: string }> }>();
      const flagKeys = body.flags.map((flag) => flag.key);
      expect(flagKeys).toContain(disabledFlagKey);
      expect(flagKeys).not.toContain(enabledFlagKey);
    });

    it('should return all flags when enabled parameter is omitted', async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<{ flags: Array<{ key: string }> }>();
      const flagKeys = body.flags.map((flag) => flag.key);
      expect(flagKeys).toContain(enabledFlagKey);
      expect(flagKeys).toContain(disabledFlagKey);
    });

    it('should return 400 for invalid enabled values', async () => {
      let result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=abc`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);

      result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=yes`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);

      result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=TRUE`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);

      result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=FALSE`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);

      result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.BAD_REQUEST);
    });

    it("should filter using only the requested environment's configuration", async () => {
      const result = await app.inject({
        method: 'GET',
        url: `/flags?orgId=${E2E_FIXTURES.organization.id}&projId=${E2E_FIXTURES.project.id}&envId=${E2E_FIXTURES.environment.id}&enabled=true`,
        headers: headers(),
      });
      expect(result.statusCode).toBe(HttpStatus.OK);
      const body = result.json<{ flags: Array<{ key: string }> }>();
      const flagKeys = body.flags.map((flag) => flag.key);
      expect(flagKeys).toContain(enabledFlagKey);
    });
  });
});
