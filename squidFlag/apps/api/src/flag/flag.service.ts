import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../platform/database/prisma.service';
import { R2Service } from '../platform/storage/r2/r2.service';
import { RedisService } from '../platform/redis/redis.service';
import {
  EnvironmentSnapshotPayloadDto,
  EnvironmentSnapshotPayload,
} from './dto/snapshot-payload.dto';
import { randomUUID, createHash } from 'node:crypto';
import { conditionSchema, type Condition } from '@squidflag/contracts';
import { _CreateFlagDto, CreateFlagDto } from './dto/create-flag.dto';
import { z } from 'zod';
import { PublishedSnapshotStatus, Prisma } from 'generated/prisma/client';
import { CreateRuleDto as CreateRuleSchema } from './dto/create-rule.dto';
import { UpdateRuleDto as UpdateRuleSchema } from './dto/update-rule.dto';
import { UpdateFlagDto as UpdateFlagSchema } from './dto/update-flag.dto';
import { PinoLogger } from 'nestjs-pino';
import { uuidRegex } from 'src/rbac/uuid-regex';
import {
  LOCK_ACQUIRE_SCRIPT,
  LOCK_RELEASE_SCRIPT,
} from './scripts/publish-lock.script';
import { RENEW_LOCK_SCRIPT } from './scripts/renew-lock.script';
import { POINTER_WATERMARK_SCRIPT } from './scripts/snapshot-pointer.script';
import {
  ConfigurationComparisonResponse,
  ConfiguredEnvironmentComparison,
  EnvironmentConfigurationComparison,
  FlagConfigurationComparison,
  FlagConfigurationDifferences,
} from './types/flag.type';
import { BatchUpdateEnvConfigDto } from './dto/batch-update-env-config.dto';

@Injectable()
export class FlagService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(R2Service) private readonly r2: R2Service,
    @Inject(RedisService) private readonly redisService: RedisService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(FlagService.name);
  }

  private async getActiveSnapshotIfCurrent(
    envId: string,
    draftRevision: number,
  ): Promise<{
    id: string;
    version: number;
    status: PublishedSnapshotStatus;
    storageKey: string;
  } | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const environment = await tx.environment.findUnique({
        where: { id: envId },
        select: {
          draftRevision: true,
          archivedAt: true,
        },
      });

      if (
        !environment ||
        environment.archivedAt !== null ||
        environment.draftRevision !== draftRevision
      ) {
        return null;
      }

      const activeSnapshot = await tx.publishedSnapshot.findFirst({
        where: {
          environmentId: envId,
          status: 'ACTIVE',
          draftRevision,
        },
        select: {
          id: true,
          version: true,
          status: true,
          storageKey: true,
        },
      });

      if (!activeSnapshot) {
        return null;
      }

      const result = await this.redisService
        .getClient()
        .eval(
          POINTER_WATERMARK_SCRIPT,
          2,
          `active-snapshot:${envId}`,
          `active-snapshot-wm:${envId}`,
          activeSnapshot.version,
          activeSnapshot.storageKey,
        );

      if (
        !Array.isArray(result) ||
        result.length !== 2 ||
        Number(result[0]) !== 0
      ) {
        throw new Error('Redis pointer synchronization failed');
      }

      return activeSnapshot;
    });
  }

  private async resolveOrganizationId(
    orgId: string | undefined,
    projId: string | undefined,
  ): Promise<string> {
    let resolvedOrgId: string;

    if (projId) {
      const project = await this.prisma.project.findFirst({
        where: {
          id: projId,
          archivedAt: null,
          ...(orgId ? { organizationId: orgId } : {}),
        },
        select: {
          organizationId: true,
        },
      });

      if (!project) {
        throw new NotFoundException('Project not found');
      }

      resolvedOrgId = project.organizationId;
    } else if (orgId) {
      resolvedOrgId = orgId;
    } else {
      throw new NotFoundException('Either orgId or projId must be provided');
    }
    const organization = await this.prisma.organization.findFirst({
      where: {
        id: resolvedOrgId,
        archivedAt: null,
      },
      select: {
        id: true,
      },
    });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }
    return organization.id;
  }

  async createFlag(
    userId: string,
    orgId: string,
    projId: string,
    envId: string,
    dto: CreateFlagDto,
  ): Promise<{
    key: string;
    name: string;
    organizationId: string;
    projectId: string;
    flagType: string;
    environmentConfigs: unknown[];
    envRevision: number;
  }> {
    const validation = _CreateFlagDto.safeParse(dto);
    if (!validation.success) {
      throw new BadRequestException('Invalid flag data');
    }
    const validatedDto = validation.data;
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: {
          id: true,
        },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }
      let flag;
      try {
        flag = await tx.featureFlag.create({
          data: {
            id: randomUUID(),
            organizationId: resolvedOrgId,
            projectId: projId,
            key: validatedDto.key,
            name: validatedDto.name,
            description: validatedDto.description,
            flagType: 'BOOLEAN',
          },
        });
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'P2002'
        ) {
          throw new ConflictException('Flag key already exists');
        }

        throw error;
      }

      const config = await tx.flagEnvironmentConfig.create({
        data: {
          id: randomUUID(),
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: env.id,
          flagId: flag.id,
          enabled: validatedDto.enabled,
          defaultValue: validatedDto.defaultValue,
        },
      });
      if (validatedDto.rules?.length) {
        const rules = validatedDto.rules.map((rule) => ({
          id: randomUUID(),
          organizationId: resolvedOrgId,
          flagEnvironmentConfigId: config.id,
          priority: rule.priority,
          conditions: rule.conditions as Prisma.InputJsonValue,
          result: rule.value,
        }));

        await tx.flagRule.createMany({
          data: rules,
        });
      }

      const updatedEnv = await tx.environment.update({
        where: {
          id: env.id,
        },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
        select: {
          draftRevision: true,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'flag.created',
          targetType: 'featureFlag',
          targetId: flag.id,
          metadata: {},
        },
      });

      return {
        key: flag.key,
        name: flag.name,
        organizationId: flag.organizationId,
        projectId: flag.projectId,
        flagType: flag.flagType,
        environmentConfigs: [config],
        envRevision: updatedEnv.draftRevision,
      };
    });
  }

  async listFlags(
    orgId: string,
    projId: string,
    envId: string,
    enabled?: boolean,
  ): Promise<{ flags: unknown[]; configs: unknown[] }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    const env = await this.prisma.environment.findFirst({
      where: {
        id: envId,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: {
        id: true,
      },
    });
    if (!env) {
      throw new NotFoundException('Environment not found');
    }
    const configWhere: Prisma.FlagEnvironmentConfigWhereInput = {
      organizationId: resolvedOrgId,
      projectId: projId,
      environmentId: env.id,
      flag: {
        archivedAt: null,
      },
    };
    let flagIds: string[] = [];
    const enabledConfigs = await this.prisma.flagEnvironmentConfig.findMany({
      where: {
        ...configWhere,
        enabled,
      },
      select: {
        flagId: true,
      },
    });
    flagIds = enabledConfigs.map((c) => c.flagId);
    const flags = await this.prisma.featureFlag.findMany({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
        ...(enabled !== undefined && flagIds.length > 0
          ? {
              id: {
                in: flagIds,
              },
            }
          : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    const configs = await this.prisma.flagEnvironmentConfig.findMany({
      where: enabled !== undefined ? { ...configWhere, enabled } : configWhere,
      include: {
        flag: true,
        flagRules: {
          orderBy: {
            priority: 'asc',
          },
        },
      },
    });
    return {
      flags,
      configs,
    };
  }

  async compareConfigurations(
    orgId: string,
    projId: string,
  ): Promise<ConfigurationComparisonResponse> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    const environments = await this.prisma.environment.findMany({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: {
        id: true,
        key: true,
        name: true,
      },
      orderBy: [{ key: 'asc' }, { id: 'asc' }],
    });

    const flags = await this.prisma.featureFlag.findMany({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: {
        id: true,
        key: true,
        name: true,
      },
      orderBy: [{ key: 'asc' }, { id: 'asc' }],
    });

    if (flags.length === 0) {
      return {
        projectId: projId,
        comparisonMode: 'across-environments',
        results: [],
      };
    }

    const envIds = environments.map((environment) => environment.id);
    const flagIds = flags.map((flag) => flag.id);

    const configs =
      envIds.length > 0
        ? await this.prisma.flagEnvironmentConfig.findMany({
            where: {
              organizationId: resolvedOrgId,
              projectId: projId,
              environmentId: {
                in: envIds,
              },
              flag: {
                id: {
                  in: flagIds,
                },
                archivedAt: null,
              },
            },
            select: {
              environmentId: true,
              flagId: true,
              enabled: true,
              defaultValue: true,
            },
          })
        : [];

    const configMap = new Map<
      string,
      Map<string, { enabled: boolean; defaultValue: boolean }>
    >();

    for (const config of configs) {
      let environmentConfigs = configMap.get(config.environmentId);

      if (!environmentConfigs) {
        environmentConfigs = new Map();
        configMap.set(config.environmentId, environmentConfigs);
      }

      environmentConfigs.set(config.flagId, {
        enabled: config.enabled,
        defaultValue: config.defaultValue,
      });
    }

    const results: FlagConfigurationComparison[] = flags.map((flag) => {
      const configurations: EnvironmentConfigurationComparison[] =
        environments.map((environment) => {
          const config = configMap.get(environment.id)?.get(flag.id);

          if (!config) {
            return {
              environmentId: environment.id,
              environmentKey: environment.key,
              environmentName: environment.name,
              configured: false,
            };
          }

          return {
            environmentId: environment.id,
            environmentKey: environment.key,
            environmentName: environment.name,
            configured: true,
            enabled: config.enabled,
            defaultValue: config.defaultValue,
          };
        });

      const configuredEnvironments = configurations.filter(
        (configuration): configuration is ConfiguredEnvironmentComparison =>
          configuration.configured,
      );

      const enabledValues: Record<string, boolean> = {};
      const defaultValueValues: Record<string, boolean> = {};

      for (const configuration of configuredEnvironments) {
        enabledValues[configuration.environmentKey] = configuration.enabled;

        defaultValueValues[configuration.environmentKey] =
          configuration.defaultValue;
      }

      const enabledDiffers = new Set(Object.values(enabledValues)).size > 1;

      const defaultValueDiffers =
        new Set(Object.values(defaultValueValues)).size > 1;

      const differences: FlagConfigurationDifferences = {};

      if (enabledDiffers) {
        differences.enabled = {
          values: enabledValues,
          note: 'Environments differ on enabled state',
        };
      }

      if (defaultValueDiffers) {
        differences.defaultValue = {
          values: defaultValueValues,
          note: 'Environments differ on default value state',
        };
      }

      return {
        flagKey: flag.key,
        flagName: flag.name,
        environments: configurations,
        ...(Object.keys(differences).length > 0 ? { differences } : {}),
      };
    });

    return {
      projectId: projId,
      comparisonMode: 'across-environments',
      results,
    };
  }

  async batchUpdateEnvConfig(
    orgId: string,
    projId: string,
    dto: BatchUpdateEnvConfigDto,
    userId: string,
  ): Promise<{
    projectId: string;
    updatedCount: number;
    updatedEnvironments: Array<{
      environmentId: string;
      draftRevision: number;
      updatedFlags: Array<{
        flagKey: string;
        changedFields: string[];
      }>;
    }>;
  }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    if (dto.projectId !== projId) {
      throw new BadRequestException(
        'Body projectId does not match query projId',
      );
    }

    const requestedFlagKeys = dto.flagKeys;
    const requestedEnvIds = dto.updates.map((update) => update.environmentId);

    if (new Set(requestedFlagKeys).size !== requestedFlagKeys.length) {
      throw new BadRequestException('Duplicate flag keys are not allowed');
    }

    if (new Set(requestedEnvIds).size !== requestedEnvIds.length) {
      throw new BadRequestException(
        'Duplicate environment IDs are not allowed',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.findFirst({
        where: {
          id: projId,
          organizationId: resolvedOrgId,
          archivedAt: null,
        },
        select: {
          id: true,
        },
      });

      if (!project) {
        throw new NotFoundException('Project not found');
      }

      const requestedEnvironmentRecords = await tx.environment.findMany({
        where: {
          id: {
            in: requestedEnvIds,
          },
          organizationId: resolvedOrgId,
        },
        select: {
          id: true,
          projectId: true,
          archivedAt: true,
        },
      });

      const validateEnvironments = (
        records: typeof requestedEnvironmentRecords,
      ): void => {
        const recordsById = new Map(
          records.map((record) => [record.id, record]),
        );

        const missingIds = requestedEnvIds.filter((id) => !recordsById.has(id));

        if (missingIds.length > 0) {
          throw new NotFoundException(
            `Environments not found: ${missingIds.join(', ')}`,
          );
        }

        const archivedEnvironments = records.filter(
          (environment) => environment.archivedAt !== null,
        );

        if (archivedEnvironments.length > 0) {
          throw new BadRequestException(
            'Archived environments cannot be updated',
          );
        }

        const otherProjectEnvironments = records.filter(
          (environment) => environment.projectId !== projId,
        );

        if (otherProjectEnvironments.length > 0) {
          throw new BadRequestException(
            'Some environments do not belong to the requested project',
          );
        }
      };

      validateEnvironments(requestedEnvironmentRecords);

      const sortedEnvIds = [...requestedEnvIds].sort();

      for (const envId of sortedEnvIds) {
        await tx.$queryRaw`
        SELECT 1
        FROM "Environment"
        WHERE id = ${envId}
        FOR UPDATE
      `;
      }

      const lockedEnvironments = await tx.environment.findMany({
        where: {
          id: {
            in: sortedEnvIds,
          },
          organizationId: resolvedOrgId,
        },
        select: {
          id: true,
          projectId: true,
          archivedAt: true,
        },
      });

      validateEnvironments(lockedEnvironments);

      const flags = await tx.featureFlag.findMany({
        where: {
          key: {
            in: requestedFlagKeys,
          },
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: {
          id: true,
          key: true,
        },
      });

      const flagsByKey = new Map(flags.map((flag) => [flag.key, flag]));

      const missingFlags = requestedFlagKeys.filter(
        (key) => !flagsByKey.has(key),
      );

      if (missingFlags.length > 0) {
        throw new NotFoundException(
          `Flags not found: ${missingFlags.join(', ')}`,
        );
      }

      const flagIds = flags.map((flag) => flag.id);

      const existingConfigs = await tx.flagEnvironmentConfig.findMany({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: {
            in: sortedEnvIds,
          },
          flagId: {
            in: flagIds,
          },
        },
        select: {
          environmentId: true,
          flagId: true,
          enabled: true,
          defaultValue: true,
        },
      });

      type ConfigValues = {
        enabled: boolean;
        defaultValue: boolean;
      };

      type ChangedField = 'enabled' | 'defaultValue';

      type FlagChange = {
        flagKey: string;
        changedFields: ChangedField[];
        before: ConfigValues;
        after: ConfigValues;
      };

      const configsByEnvironment = new Map<string, Map<string, ConfigValues>>();

      for (const config of existingConfigs) {
        let environmentConfigs = configsByEnvironment.get(config.environmentId);

        if (!environmentConfigs) {
          environmentConfigs = new Map();
          configsByEnvironment.set(config.environmentId, environmentConfigs);
        }

        environmentConfigs.set(config.flagId, {
          enabled: config.enabled,
          defaultValue: config.defaultValue,
        });
      }

      for (const envId of sortedEnvIds) {
        const environmentConfigs = configsByEnvironment.get(envId);

        for (const flagKey of requestedFlagKeys) {
          const flag = flagsByKey.get(flagKey);

          if (!flag) {
            throw new NotFoundException(`Flag not found: ${flagKey}`);
          }

          if (!environmentConfigs?.has(flag.id)) {
            throw new NotFoundException(
              `Configuration not found for flag ${flagKey} in environment ${envId}`,
            );
          }
        }
      }

      const changesByEnvironment = new Map<string, Map<string, FlagChange>>();

      for (const update of dto.updates) {
        const envId = update.environmentId;
        const environmentConfigs = configsByEnvironment.get(envId);

        if (!environmentConfigs) {
          throw new NotFoundException('Environment configurations not found');
        }

        for (const flagKey of requestedFlagKeys) {
          const flag = flagsByKey.get(flagKey);

          if (!flag) {
            throw new NotFoundException(`Flag not found: ${flagKey}`);
          }

          const current = environmentConfigs.get(flag.id);

          if (!current) {
            throw new NotFoundException(
              `Configuration not found for flag ${flagKey} in environment ${envId}`,
            );
          }

          const next: ConfigValues = {
            enabled:
              update.enabled !== undefined ? update.enabled : current.enabled,
            defaultValue:
              update.defaultValue !== undefined
                ? update.defaultValue
                : current.defaultValue,
          };

          const changedFields: ChangedField[] = [];

          if (next.enabled !== current.enabled) {
            changedFields.push('enabled');
          }

          if (next.defaultValue !== current.defaultValue) {
            changedFields.push('defaultValue');
          }

          if (changedFields.length === 0) {
            continue;
          }

          let environmentChanges = changesByEnvironment.get(envId);

          if (!environmentChanges) {
            environmentChanges = new Map();
            changesByEnvironment.set(envId, environmentChanges);
          }

          environmentChanges.set(flag.id, {
            flagKey,
            changedFields,
            before: {
              enabled: current.enabled,
              defaultValue: current.defaultValue,
            },
            after: next,
          });
        }
      }

      if (changesByEnvironment.size === 0) {
        return {
          projectId: projId,
          updatedCount: 0,
          updatedEnvironments: [],
        };
      }

      const updatedEnvironments: Array<{
        environmentId: string;
        draftRevision: number;
        updatedFlags: Array<{
          flagKey: string;
          changedFields: string[];
        }>;
      }> = [];

      let updatedCount = 0;

      const changedEnvIds = [...changesByEnvironment.keys()].sort();

      for (const envId of changedEnvIds) {
        const environmentChanges = changesByEnvironment.get(envId);

        if (!environmentChanges) {
          continue;
        }

        const sortedFlagChanges = [...environmentChanges.values()].sort(
          (a, b) => a.flagKey.localeCompare(b.flagKey),
        );

        for (const change of sortedFlagChanges) {
          const data: {
            enabled?: boolean;
            defaultValue?: boolean;
          } = {};

          if (change.changedFields.includes('enabled')) {
            data.enabled = change.after.enabled;
          }

          if (change.changedFields.includes('defaultValue')) {
            data.defaultValue = change.after.defaultValue;
          }

          const flag = flagsByKey.get(change.flagKey);

          if (!flag) {
            throw new NotFoundException(`Flag not found: ${change.flagKey}`);
          }

          const updateResult = await tx.flagEnvironmentConfig.updateMany({
            where: {
              organizationId: resolvedOrgId,
              projectId: projId,
              environmentId: envId,
              flagId: flag.id,
              flag: {
                archivedAt: null,
              },
            },
            data,
          });

          if (updateResult.count !== 1) {
            throw new NotFoundException(
              `Configuration not found for flag ${change.flagKey} in environment ${envId}`,
            );
          }
        }

        const updatedEnvironment = await tx.environment.update({
          where: {
            id: envId,
          },
          data: {
            draftRevision: {
              increment: 1,
            },
          },
          select: {
            draftRevision: true,
          },
        });

        const auditFlags = sortedFlagChanges.map((change) => ({
          flagKey: change.flagKey,
          changes: {
            ...(change.changedFields.includes('enabled')
              ? {
                  enabled: {
                    before: change.before.enabled,
                    after: change.after.enabled,
                  },
                }
              : {}),
            ...(change.changedFields.includes('defaultValue')
              ? {
                  defaultValue: {
                    before: change.before.defaultValue,
                    after: change.after.defaultValue,
                  },
                }
              : {}),
          },
        }));

        await tx.auditLog.create({
          data: {
            organizationId: resolvedOrgId,
            actorUserId: userId,
            actorLabel: userId,
            action: 'flag.env_config.updated',
            targetType: 'environment',
            targetId: envId,
            metadata: {
              environmentId: envId,
              flags: auditFlags,
            },
          },
        });

        updatedCount += sortedFlagChanges.length;

        updatedEnvironments.push({
          environmentId: envId,
          draftRevision: updatedEnvironment.draftRevision,
          updatedFlags: sortedFlagChanges.map((change) => ({
            flagKey: change.flagKey,
            changedFields: change.changedFields,
          })),
        });
      }

      return {
        projectId: projId,
        updatedCount,
        updatedEnvironments,
      };
    });
  }

  async getFlag(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
  ): Promise<{ flag: unknown; config: unknown; rules: unknown[] }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);
    const env = await this.prisma.environment.findFirst({
      where: {
        id: envId,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: {
        id: true,
      },
    });
    if (!env) {
      throw new NotFoundException('Environment not found');
    }
    const flag = await this.prisma.featureFlag.findFirst({
      where: {
        key: flagKey,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
    });
    if (!flag) {
      throw new NotFoundException('Flag not found');
    }
    const config = await this.prisma.flagEnvironmentConfig.findFirst({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        environmentId: env.id,
        flagId: flag.id,
      },
      include: {
        flagRules: {
          orderBy: {
            priority: 'asc',
          },
        },
      },
    });
    if (!config) {
      throw new NotFoundException('Flag configuration not found');
    }
    return {
      flag,
      config,
      rules: config.flagRules.map((rule) => ({
        id: rule.id,
        priority: rule.priority,
        conditions: rule.conditions,
        value: rule.result,
      })),
    };
  }

  async updateFlag(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
    dto: {
      name?: string;
      enabled?: boolean;
      defaultValue?: boolean;
      description?: string | null;
    },
    userId: string,
  ): Promise<{ flag: unknown; config: unknown; envRevision: number }> {
    const validation = UpdateFlagSchema.safeParse(dto);
    if (!validation.success) {
      throw new BadRequestException('Invalid flag data');
    }
    const validatedDto = validation.data;
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flag = await tx.featureFlag.findFirst({
        where: {
          key: flagKey,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!flag) {
        throw new NotFoundException('Flag not found');
      }

      const config = await tx.flagEnvironmentConfig.findFirst({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: env.id,
          flagId: flag.id,
        },
        select: { id: true },
      });

      if (!config) {
        throw new NotFoundException('Flag configuration not found');
      }

      const flagData =
        validatedDto.name !== undefined
          ? { name: validatedDto.name }
          : undefined;

      const descriptionData =
        validatedDto.description !== undefined
          ? { description: validatedDto.description }
          : undefined;

      const configData = {
        ...(validatedDto.enabled !== undefined
          ? { enabled: validatedDto.enabled }
          : {}),
        ...(validatedDto.defaultValue !== undefined
          ? { defaultValue: validatedDto.defaultValue }
          : {}),
      };

      if (
        !flagData &&
        Object.keys(configData).length === 0 &&
        descriptionData?.description === undefined
      ) {
        throw new BadRequestException('At least one field must be provided');
      }

      const updateFlagData: Prisma.FeatureFlagUpdateInput = {
        ...flagData,
        ...descriptionData,
      };

      const updatedFlag =
        flagData || descriptionData
          ? await tx.featureFlag.update({
              where: { id: flag.id },
              data: updateFlagData,
            })
          : await tx.featureFlag.findUniqueOrThrow({
              where: { id: flag.id },
            });

      const updatedConfig =
        Object.keys(configData).length > 0
          ? await tx.flagEnvironmentConfig.update({
              where: { id: config.id },
              data: configData,
              include: {
                flagRules: {
                  orderBy: { priority: 'asc' },
                },
              },
            })
          : await tx.flagEnvironmentConfig.findUniqueOrThrow({
              where: { id: config.id },
              include: {
                flagRules: {
                  orderBy: { priority: 'asc' },
                },
              },
            });
      const updatedEnv = await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: { increment: 1 },
        },
        select: {
          draftRevision: true,
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'flag.updated',
          targetType: 'featureFlag',
          targetId: flag.id,
          metadata: {
            name: validatedDto.name ?? null,
            enabled: validatedDto.enabled ?? null,
            defaultValue: validatedDto.defaultValue ?? null,
            description: validatedDto.description ?? null,
          },
        },
      });
      return {
        flag: updatedFlag,
        config: updatedConfig,
        envRevision: updatedEnv.draftRevision,
      };
    });
  }

  async deleteFlag(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
    userId: string,
  ): Promise<{ success: boolean }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: {
          id: true,
        },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flag = await tx.featureFlag.findFirst({
        where: {
          key: flagKey,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: {
          id: true,
        },
      });

      if (!flag) {
        throw new NotFoundException('Flag not found');
      }

      const config = await tx.flagEnvironmentConfig.findFirst({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: env.id,
          flagId: flag.id,
        },
        select: {
          id: true,
        },
      });

      if (!config) {
        throw new NotFoundException('Flag configuration not found');
      }

      await tx.featureFlag.update({
        where: {
          id: flag.id,
        },
        data: {
          archivedAt: new Date(),
        },
      });
      await tx.environment.update({
        where: {
          id: env.id,
        },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'flag.archived',
          targetType: 'featureFlag',
          targetId: flag.id,
          metadata: {},
        },
      });
      return {
        success: true,
      };
    });
  }

  async saveDraft(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
    userId: string,
  ): Promise<{ success: boolean }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    if (!uuidRegex.test(envId)) {
      throw new NotFoundException('Environment not found');
    }

    const flag = await this.prisma.featureFlag.findFirst({
      where: {
        key: flagKey,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: { id: true },
    });

    if (!flag) {
      throw new NotFoundException('Flag not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true, draftRevision: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'draft.saved',
          targetType: 'featureFlag',
          targetId: flag.id,
          metadata: {},
        },
      });

      return {
        success: true,
      };
    });
  }

  async addRule(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
    dto: {
      priority: number;
      conditions: { attribute: string; operator: string; value: unknown }[];
      value: boolean;
    },
    userId: string,
  ): Promise<{
    id: string;
    priority: number;
    conditions: Prisma.JsonValue;
    result: boolean;
  }> {
    const validation = CreateRuleSchema.safeParse(dto);
    if (!validation.success) {
      throw new BadRequestException('Invalid rule data');
    }
    const validatedDto = validation.data;
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flag = await tx.featureFlag.findFirst({
        where: {
          key: flagKey,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!flag) {
        throw new NotFoundException('Flag not found');
      }

      const config = await tx.flagEnvironmentConfig.findFirst({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: env.id,
          flagId: flag.id,
        },
        select: { id: true },
      });

      if (!config) {
        throw new NotFoundException('Flag configuration not found');
      }
      const conditionsValidation = z
        .array(conditionSchema)
        .safeParse(validatedDto.conditions);

      if (!conditionsValidation.success) {
        throw new BadRequestException('Invalid rule conditions');
      }

      const rule = await tx.flagRule.create({
        data: {
          id: randomUUID(),
          organizationId: resolvedOrgId,
          flagEnvironmentConfigId: config.id,
          priority: validatedDto.priority,
          conditions: conditionsValidation.data,
          result: validatedDto.value,
        },
      });

      await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: { increment: 1 },
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'rule.created',
          targetType: 'flagRule',
          targetId: rule.id,
          metadata: {},
        },
      });
      return {
        id: rule.id,
        priority: rule.priority,
        conditions: rule.conditions,
        result: rule.result,
      };
    });
  }

  async updateRule(
    flagKey: string,
    ruleId: string,
    orgId: string,
    projId: string,
    envId: string,
    dto: {
      priority?: number;
      conditions?: { attribute: string; operator: string; value: unknown }[];
      value?: boolean;
    },
    userId: string,
  ): Promise<{
    priority: number;
    envRevision: number;
    conditions: Prisma.JsonValue;
    result: boolean;
  }> {
    const validation = UpdateRuleSchema.safeParse(dto);
    if (!validation.success) {
      throw new BadRequestException('Invalid rule data');
    }
    const validatedDto = validation.data;
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flag = await tx.featureFlag.findFirst({
        where: {
          key: flagKey,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!flag) {
        throw new NotFoundException('Flag not found');
      }

      const rule = await tx.flagRule.findFirst({
        where: {
          id: ruleId,
          organizationId: resolvedOrgId,
          flagEnvironmentConfig: {
            is: {
              organizationId: resolvedOrgId,
              projectId: projId,
              environmentId: env.id,
              flagId: flag.id,
            },
          },
        },
      });

      if (!rule) {
        throw new NotFoundException('Rule not found');
      }

      const updateData: Prisma.FlagRuleUpdateInput = {};

      if (dto.priority !== undefined) {
        updateData.priority = dto.priority;
      }

      if (dto.conditions !== undefined) {
        const conditionsValidation = z
          .array(conditionSchema)
          .safeParse(validatedDto.conditions);
        if (!conditionsValidation.success) {
          throw new BadRequestException('Invalid rule conditions');
        }
        updateData.conditions = conditionsValidation.data;
      }

      if (dto.value !== undefined) {
        updateData.result = dto.value;
      }

      if (Object.keys(updateData).length === 0) {
        throw new BadRequestException('At least one field must be provided');
      }

      const updatedRule = await tx.flagRule.update({
        where: { id: rule.id },
        data: updateData,
      });

      const updatedEnv = await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: { increment: 1 },
        },
        select: {
          draftRevision: true,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'rule.updated',
          targetType: 'flagRule',
          targetId: rule.id,
          metadata: {},
        },
      });
      return {
        priority: updatedRule.priority,
        conditions: updatedRule.conditions,
        result: updatedRule.result,
        envRevision: updatedEnv.draftRevision,
      };
    });
  }

  async removeRule(
    flagKey: string,
    ruleId: string,
    orgId: string,
    projId: string,
    envId: string,
    userId: string,
  ): Promise<{ success: boolean }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flag = await tx.featureFlag.findFirst({
        where: {
          key: flagKey,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true },
      });

      if (!flag) {
        throw new NotFoundException('Flag not found');
      }

      const config = await tx.flagEnvironmentConfig.findFirst({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: env.id,
          flagId: flag.id,
        },
        select: { id: true },
      });

      if (!config) {
        throw new NotFoundException('Flag configuration not found');
      }

      const rule = await tx.flagRule.findFirst({
        where: {
          id: ruleId,
          organizationId: resolvedOrgId,
          flagEnvironmentConfigId: config.id,
        },
        select: {
          id: true,
        },
      });

      if (!rule) {
        throw new NotFoundException('Rule not found');
      }

      await tx.flagRule.delete({
        where: { id: rule.id },
      });

      await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: { increment: 1 },
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: resolvedOrgId,
          actorUserId: userId,
          actorLabel: userId,
          action: 'rule.deleted',
          targetType: 'flagRule',
          targetId: rule.id,
          metadata: {},
        },
      });
      return {
        success: true,
      };
    });
  }

  async discardDraft(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
  ): Promise<{ success: boolean }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    if (!uuidRegex.test(envId)) {
      throw new NotFoundException('Environment not found');
    }
    const flag = await this.prisma.featureFlag.findFirst({
      where: {
        key: flagKey,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: { id: true },
    });

    if (!flag) {
      throw new NotFoundException('Flag not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true, draftRevision: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }

      const flags = await tx.featureFlag.findMany({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        orderBy: {
          createdAt: 'asc',
        },
      });

      const publishedSnapshot = await tx.publishedSnapshot.findFirst({
        where: {
          environmentId: env.id,
          status: 'ACTIVE',
        },
        orderBy: {
          version: 'desc',
        },
        select: {
          id: true,
          version: true,
          storageKey: true,
          checksum: true,
          draftRevision: true,
        },
      });

      if (!publishedSnapshot) {
        return {
          success: false,
        };
      }

      if (!this.r2) {
        throw new BadRequestException('R2Service not configured');
      }
      const { body: bodyBytes, checksum: r2Checksum } = await this.r2.getObject(
        publishedSnapshot.storageKey,
      );
      const payloadChecksum = createHash('sha256')
        .update(bodyBytes)
        .digest('hex');
      if (
        payloadChecksum !== r2Checksum ||
        payloadChecksum !== publishedSnapshot.checksum
      ) {
        throw new BadRequestException('Snapshot checksum mismatch');
      }
      const bodyString = Buffer.from(bodyBytes).toString('utf8');
      const parsedBody: unknown = JSON.parse(bodyString);
      const payload: EnvironmentSnapshotPayload =
        EnvironmentSnapshotPayloadDto.parse(parsedBody);
      await this.restoreFromSnapshot(
        tx,
        env.id,
        resolvedOrgId,
        projId,
        flags,
        payload,
      );
      await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
      });
      return {
        success: true,
      };
    });
  }
  private async restoreFromSnapshot(
    tx: Prisma.TransactionClient,
    envId: string,
    resolvedOrgId: string,
    projId: string,
    flags: Array<{ id: string }>,
    payload: EnvironmentSnapshotPayload,
  ): Promise<{ success: boolean }> {
    for (const flag of flags) {
      const config = await tx.flagEnvironmentConfig.findFirst({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          environmentId: envId,
          flagId: flag.id,
        },
        select: {
          id: true,
          enabled: true,
          defaultValue: true,
          flagRules: true,
        },
      });

      if (!config) {
        continue;
      }
      const snapshotFlag = payload.flags.find((sf) => sf.flagId === flag.id);
      if (!snapshotFlag) {
        continue;
      }
      await tx.flagEnvironmentConfig.update({
        where: { id: config.id },
        data: {
          enabled: snapshotFlag.enabled,
          defaultValue: snapshotFlag.defaultValue,
        },
      });
      const snapshotRuleIds = new Set(snapshotFlag.rules.map((r) => r.id));
      await tx.flagRule.deleteMany({
        where: {
          flagEnvironmentConfigId: config.id,
          id: {
            notIn: [...snapshotRuleIds],
          },
        },
      });
      const existingRules = await tx.flagRule.findMany({
        where: { flagEnvironmentConfigId: config.id },
        select: {
          id: true,
          priority: true,
          conditions: true,
          result: true,
        },
      });
      const existingRuleMap = new Map<
        string,
        {
          id: string;
          priority: number;
          conditions: {
            attribute: string;
            operator: string;
            value: unknown;
          };
          result: boolean;
        }
      >(
        existingRules.map((r) => [
          r.id,
          {
            id: r.id,
            priority: r.priority,
            conditions: r.conditions as {
              attribute: string;
              operator: string;
              value: unknown;
            },
            result: r.result,
          },
        ]),
      );
      for (const payloadRule of snapshotFlag.rules) {
        if (existingRuleMap.has(payloadRule.id)) {
          const existingRule = existingRuleMap.get(payloadRule.id)!;
          await tx.flagRule.update({
            where: { id: existingRule.id },
            data: {
              priority: payloadRule.priority,
              conditions: payloadRule.conditions as Prisma.InputJsonValue,
              result: payloadRule.result,
            },
          });
        } else {
          await tx.flagRule.create({
            data: {
              id: payloadRule.id,
              organizationId: resolvedOrgId,
              flagEnvironmentConfigId: config.id,
              priority: payloadRule.priority,
              conditions: payloadRule.conditions as Prisma.InputJsonValue,
              result: payloadRule.result,
            },
          });
        }
      }
    }

    return { success: true };
  }

  async revertDraft(
    flagKey: string,
    orgId: string,
    projId: string,
    envId: string,
    body: { targetVersion: number },
  ): Promise<{ success: boolean }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    if (!uuidRegex.test(envId)) {
      throw new NotFoundException('Environment not found');
    }
    const flag = await this.prisma.featureFlag.findFirst({
      where: {
        key: flagKey,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: { id: true },
    });

    if (!flag) {
      throw new NotFoundException('Flag not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM "Environment"
      WHERE id = ${envId}
      FOR UPDATE
    `;
      const env = await tx.environment.findFirst({
        where: {
          id: envId,
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        select: { id: true, draftRevision: true },
      });

      if (!env) {
        throw new NotFoundException('Environment not found');
      }
      const targetSnapshot = await tx.publishedSnapshot.findFirst({
        where: {
          environmentId: env.id,
          status: {
            in: ['ACTIVE', 'SUPERSEDED'],
          },
          version: body.targetVersion,
        },
        select: {
          id: true,
          version: true,
          storageKey: true,
          checksum: true,
          draftRevision: true,
        },
      });

      if (!targetSnapshot) {
        throw new NotFoundException('Snapshot not found');
      }

      let payload: EnvironmentSnapshotPayload;
      try {
        if (!this.r2) {
          throw new BadRequestException('R2Service not configured');
        } else {
          const { body: bodyBytes, checksum: r2Checksum } =
            await this.r2.getObject(targetSnapshot.storageKey);
          const payloadChecksum = createHash('sha256')
            .update(bodyBytes)
            .digest('hex');
          if (
            payloadChecksum !== r2Checksum ||
            payloadChecksum !== targetSnapshot.checksum
          ) {
            throw new BadRequestException('Snapshot checksum mismatch');
          }
          payload = EnvironmentSnapshotPayloadDto.parse(
            JSON.parse(Buffer.from(bodyBytes).toString('utf8')),
          );
        }
      } catch (error) {
        if (error instanceof BadRequestException) {
          throw error;
        }
        throw new BadRequestException('Failed to read snapshot', {
          cause: error,
        });
      }

      const flags = await tx.featureFlag.findMany({
        where: {
          organizationId: resolvedOrgId,
          projectId: projId,
          archivedAt: null,
        },
        orderBy: {
          createdAt: 'asc',
        },
      });

      await this.restoreFromSnapshot(
        tx,
        env.id,
        resolvedOrgId,
        projId,
        flags,
        payload,
      );
      await tx.environment.update({
        where: { id: env.id },
        data: {
          draftRevision: {
            increment: 1,
          },
        },
      });
      return {
        success: true,
      };
    });
  }
  async publishSnapshot(
    orgId: string,
    projId: string,
    envId: string,
    userId: string,
  ): Promise<{
    success: boolean;
    publishedSnapshot: {
      id: string;
      version: number;
      status: PublishedSnapshotStatus;
      storageKey: string;
    };
    draftRevision: number;
  }> {
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    if (!uuidRegex.test(envId)) {
      throw new NotFoundException('Environment not found');
    }

    const env = await this.prisma.environment.findFirst({
      where: {
        id: envId,
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      select: {
        id: true,
        draftRevision: true,
        project: {
          select: {
            id: true,
            slug: true,
          },
        },
        organizationId: true,
      },
    });

    if (!env) {
      throw new NotFoundException('Environment not found');
    }

    await this.redisService.getClient().hset(`env-ownership:${env.id}`, {
      organizationId: env.organizationId,
      projectId: env.project.id ?? '',
    });

    const flagConfigs = await this.prisma.flagEnvironmentConfig.findMany({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        environmentId: env.id,
        flag: {
          archivedAt: null,
        },
      },
      include: {
        flag: true,
        flagRules: {
          orderBy: {
            priority: 'asc',
          },
        },
      },
    });

    const snapshotFlags = flagConfigs.map((config) => {
      const flag = config.flag;
      const rules = config.flagRules.map((rule) => ({
        id: rule.id,
        priority: rule.priority,
        conditions: rule.conditions as Condition[],
        result: rule.result,
      }));
      return {
        flagId: flag.id,
        enabled: config.enabled,
        defaultValue: config.defaultValue,
        rules,
      };
    });

    const payload: EnvironmentSnapshotPayload = {
      flags: snapshotFlags,
    };

    const body = Buffer.from(JSON.stringify(payload, null, 2));

    const checksum = createHash('sha256').update(body).digest('hex');

    const OWNER_TOKEN = randomUUID();
    const LOCK_KEY = `publish-lock:${envId}`;
    let lockAcquired = false;
    let renewalState: 'running' | 'failed/lost' | 'stopped' = 'stopped';
    let renewalFailed = false;
    let renewalId: NodeJS.Timeout | null = null;
    const renewal = {
      inFlight: null as Promise<void> | null,
    };
    let lockResult = '';
    const MAX_LOCK_RETRIES = 10;
    let retryCount = 0;
    while (!lockAcquired && retryCount < MAX_LOCK_RETRIES) {
      lockResult = (await this.redisService
        .getClient()
        .eval(LOCK_ACQUIRE_SCRIPT, 1, LOCK_KEY, OWNER_TOKEN, 300)) as string;
      if (lockResult === 'OK') {
        lockAcquired = true;
      } else {
        retryCount++;
        await new Promise((r) => setTimeout(r, 100 * retryCount));
      }
    }
    if (!lockAcquired) {
      return {
        success: false,
        publishedSnapshot: {
          id: '',
          version: 0,
          status: 'FAILED',
          storageKey: '',
        },
        draftRevision: env.draftRevision,
      };
    }
    try {
      renewalState = 'running';

      renewalId = setInterval(() => {
        if (renewalState !== 'running' || renewal.inFlight !== null) {
          return;
        }

        renewal.inFlight = (async () => {
          try {
            const result = await this.redisService
              .getClient()
              .eval(RENEW_LOCK_SCRIPT, 1, LOCK_KEY, OWNER_TOKEN);

            if (result !== 1 && result !== '1') {
              renewalFailed = true;
              renewalState = 'failed/lost';
            }
          } catch (error) {
            renewalFailed = true;
            renewalState = 'failed/lost';

            this.logger.error(
              `Failed to renew publish lock for environment ${envId}`,
              error,
            );
          } finally {
            renewal.inFlight = null;
          }
        })();
      }, 60_000);
      const existingActive: Awaited<
        ReturnType<typeof this.getActiveSnapshotIfCurrent>
      > = await this.getActiveSnapshotIfCurrent(env.id, env.draftRevision);

      if (existingActive) {
        if (renewal.inFlight !== null) {
          await renewal.inFlight;
        }

        if (renewalFailed) {
          throw new ConflictException('Publish lock was lost');
        }

        return {
          success: true,
          publishedSnapshot: existingActive,
          draftRevision: env.draftRevision,
        };
      }

      const maxVersionRow = await this.prisma.publishedSnapshot.findFirst({
        where: { environmentId: env.id },
        select: { version: true },
        orderBy: { version: 'desc' },
      });

      const newVersion: number = (maxVersionRow?.version ?? 0) + 1;

      const storageKey: string = `snapshots/${env.id}/${newVersion}.json`;

      let pendingSnapshot: Prisma.PublishedSnapshotGetPayload<{
        select: {
          id: true;
          version: true;
          status: true;
          storageKey: true;
          checksum: true;
          sizeBytes: true;
          draftRevision: true;
        };
      }> | null = null;
      try {
        pendingSnapshot = await this.prisma.publishedSnapshot.create({
          data: {
            organizationId: resolvedOrgId,
            projectId: projId,
            environmentId: env.id,
            version: newVersion,
            status: 'PENDING',
            storageKey,
            checksum,
            sizeBytes: body.length,
            draftRevision: env.draftRevision,
            sourceVersion: undefined,
            comment: undefined,
            createdByUserId: userId,
          },
          select: {
            id: true,
            version: true,
            status: true,
            storageKey: true,
            checksum: true,
            sizeBytes: true,
            draftRevision: true,
          },
        });
      } catch (createError) {
        if (
          createError instanceof Prisma.PrismaClientKnownRequestError &&
          createError.code === 'P2002'
        ) {
          const freshMax = await this.prisma.publishedSnapshot.findFirst({
            where: { environmentId: env.id },
            select: { version: true },
            orderBy: { version: 'desc' },
          });

          const freshVersion: number = (freshMax?.version ?? 0) + 1;
          try {
            pendingSnapshot = await this.prisma.publishedSnapshot.create({
              data: {
                organizationId: resolvedOrgId,
                projectId: projId,
                environmentId: env.id,
                version: freshVersion,
                status: 'PENDING',
                storageKey: `snapshots/${env.id}/${freshVersion}.json`,
                checksum,
                sizeBytes: body.length,
                draftRevision: env.draftRevision,
                sourceVersion: undefined,
                comment: undefined,
                createdByUserId: userId,
              },
            });
          } catch (retryError) {
            if (
              retryError instanceof Prisma.PrismaClientKnownRequestError &&
              retryError.code === 'P2002'
            ) {
              return {
                success: false,
                publishedSnapshot: {
                  id: '',
                  version: freshVersion,
                  status: 'FAILED',
                  storageKey: `snapshots/${env.id}/${freshVersion}.json`,
                },
                draftRevision: env.draftRevision,
              };
            } else {
              throw retryError;
            }
          }
        } else {
          throw createError;
        }
      }

      if (pendingSnapshot === null) {
        return {
          success: false,
          publishedSnapshot: {
            id: '',
            version: newVersion,
            status: 'FAILED',
            storageKey: `snapshots/${env.id}/${newVersion}.json`,
          },
          draftRevision: env.draftRevision,
        };
      }

      let uploadFailed = false;
      try {
        if (!this.r2) {
          throw new Error('R2 service is not available');
        }
        await this.r2.putObject(pendingSnapshot.storageKey, body);
      } catch {
        uploadFailed = true;
      }

      if (uploadFailed) {
        await this.prisma.publishedSnapshot.updateMany({
          where: {
            id: pendingSnapshot.id,
            status: 'PENDING',
          },
          data: {
            status: 'FAILED',
            failureCode: 'R2_UPLOAD_FAILED',
          },
        });

        return {
          success: false,
          publishedSnapshot: {
            id: pendingSnapshot.id,
            version: pendingSnapshot.version,
            status: 'FAILED',
            storageKey: pendingSnapshot.storageKey,
          },
          draftRevision: env.draftRevision,
        };
      }

      if (renewal.inFlight !== null) {
        await renewal.inFlight;
      }

      if (renewalFailed) {
        await this.prisma.publishedSnapshot.updateMany({
          where: {
            id: pendingSnapshot.id,
            status: 'PENDING',
          },
          data: {
            status: 'FAILED',
            failureCode: 'LOCK_LOST',
          },
        });

        return {
          success: false,
          publishedSnapshot: {
            id: pendingSnapshot.id,
            version: pendingSnapshot.version,
            status: 'FAILED',
            storageKey: pendingSnapshot.storageKey,
          },
          draftRevision: env.draftRevision,
        };
      }

      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`
          SELECT 1
          FROM "Environment"
          WHERE id = ${env.id}
          FOR UPDATE
          `;
          if (renewal.inFlight !== null) {
            await renewal.inFlight;
          }

          if (renewalFailed) {
            throw new Error('Publish lock was lost before snapshot activation');
          }
          const currentEnvironment = await tx.environment.findUnique({
            where: { id: env.id },
            select: {
              draftRevision: true,
              archivedAt: true,
            },
          });

          if (!currentEnvironment || currentEnvironment.archivedAt !== null) {
            throw new NotFoundException('Environment not found');
          }

          if (
            currentEnvironment.draftRevision !== pendingSnapshot.draftRevision
          ) {
            throw new ConflictException(
              'Environment configuration has changed',
            );
          }
          const currentActive = await tx.publishedSnapshot.findFirst({
            where: {
              environmentId: env.id,
              status: 'ACTIVE',
            },
            select: {
              version: true,
            },
          });

          if (
            currentActive &&
            currentActive.version >= pendingSnapshot.version
          ) {
            throw new Error(
              `Stale publish: cannot activate version ${pendingSnapshot.version}; current ACTIVE is v${currentActive.version}`,
            );
          }

          await tx.publishedSnapshot.updateMany({
            where: {
              environmentId: env.id,
              status: 'ACTIVE',
              NOT: { id: pendingSnapshot.id },
            },
            data: {
              status: 'SUPERSEDED',
              failureCode: undefined,
            },
          });

          await tx.publishedSnapshot.update({
            where: { id: pendingSnapshot.id },
            data: {
              status: 'ACTIVE',
              activatedAt: new Date(),
            },
          });

          const pointerUpdateResult = await this.redisService
            .getClient()
            .eval(
              POINTER_WATERMARK_SCRIPT,
              2,
              `active-snapshot:${env.id}`,
              `active-snapshot-wm:${env.id}`,
              pendingSnapshot.version,
              pendingSnapshot.storageKey,
            );

          if (
            !Array.isArray(pointerUpdateResult) ||
            pointerUpdateResult.length !== 2 ||
            Number(pointerUpdateResult[0]) !== 0
          ) {
            throw new Error('Redis pointer synchronization failed');
          }

          this.logger.info({
            envId,
            version: pendingSnapshot.version,
            pointerUpdateResult,
          });
        });
      } catch (error) {
        await this.prisma.publishedSnapshot.updateMany({
          where: {
            id: pendingSnapshot.id,
            status: 'PENDING',
          },
          data: {
            status: 'FAILED',
            failureCode: renewalFailed ? 'LOCK_LOST' : 'ACTIVATION_FAILED',
          },
        });

        throw error;
      }
      try {
        await this.r2.putObject(
          `ACTIVE/${envId}/manifest.json`,
          Buffer.from(
            JSON.stringify({
              storageKey: pendingSnapshot.storageKey,
            }),
          ),
        );
      } catch {
        this.logger.error(
          `Manifest write failed for environment ${envId} after successful PostgreSQL activation and Redis sync`,
        );
      }

      const result = {
        success: true,
        publishedSnapshot: {
          id: pendingSnapshot.id,
          version: pendingSnapshot.version,
          status: 'ACTIVE' as const,
          storageKey: pendingSnapshot.storageKey,
        },
        draftRevision: env.draftRevision,
      };

      return result;
    } finally {
      renewalState = 'stopped';

      if (renewalId !== null) {
        clearInterval(renewalId);
      }

      const inFlightRenewal = renewal.inFlight;

      if (inFlightRenewal !== null) {
        await inFlightRenewal;
      }

      await this.releasePublishLock(envId, OWNER_TOKEN);
    }
  }
  private async releasePublishLock(
    envId: string,
    ownerToken: string,
  ): Promise<void> {
    const client = this.redisService.getClient();
    const LOCK_KEY = `publish-lock:${envId}`;
    try {
      await client.eval(LOCK_RELEASE_SCRIPT, 1, LOCK_KEY, ownerToken);
    } catch {
      this.logger.warn(
        `Publish lock release failed for environment ${envId}; key will self-expire after lease`,
      );
    }
  }
}
