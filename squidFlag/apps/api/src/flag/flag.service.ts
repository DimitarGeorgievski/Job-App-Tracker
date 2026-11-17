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
import { conditionSchema } from '@squidflag/contracts';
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
import { POINTER_WATERMARK_SCRIPT } from './scripts/snapshot-pointer.script';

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
    const flags = await this.prisma.featureFlag.findMany({
      where: {
        organizationId: resolvedOrgId,
        projectId: projId,
        archivedAt: null,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    const configs = await this.prisma.flagEnvironmentConfig.findMany({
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
        rules: {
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
        rules: {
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
      rules: config.rules.map((rule) => ({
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
    dto: { name?: string; enabled?: boolean; defaultValue?: boolean },
    userId: string,
  ): Promise<{ flag: unknown; config: unknown; envRevision: number }> {
    const validation = UpdateFlagSchema.safeParse(dto);
    if (!validation.success) {
      throw new BadRequestException('Invalid flag data');
    }
    const validatedDto = validation.data;
    const resolvedOrgId = await this.resolveOrganizationId(orgId, projId);

    return this.prisma.$transaction(async (tx) => {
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

      const configData = {
        ...(validatedDto.enabled !== undefined
          ? { enabled: validatedDto.enabled }
          : {}),
        ...(validatedDto.defaultValue !== undefined
          ? { defaultValue: validatedDto.defaultValue }
          : {}),
      };

      if (!flagData && Object.keys(configData).length === 0) {
        throw new BadRequestException('At least one field must be provided');
      }

      const updatedFlag = flagData
        ? await tx.featureFlag.update({
            where: { id: flag.id },
            data: flagData,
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
                rules: {
                  orderBy: { priority: 'asc' },
                },
              },
            })
          : await tx.flagEnvironmentConfig.findUniqueOrThrow({
              where: { id: config.id },
              include: {
                rules: {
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
      return this.restoreFromSnapshot(
        tx,
        env.id,
        resolvedOrgId,
        projId,
        flags,
        payload,
      );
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
        select: { id: true, enabled: true, defaultValue: true, rules: true },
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
          status: 'ACTIVE',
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

      return this.restoreFromSnapshot(
        tx,
        env.id,
        resolvedOrgId,
        projId,
        flags,
        payload,
      );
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
    const preLockExistingActive = await this.prisma.publishedSnapshot.findFirst(
      {
        where: {
          environmentId: env.id,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          version: true,
          status: true,
          draftRevision: true,
          storageKey: true,
        },
      },
    );
    if (
      preLockExistingActive &&
      preLockExistingActive.status === 'ACTIVE' &&
      preLockExistingActive.draftRevision === env.draftRevision
    ) {
      return {
        success: true,
        publishedSnapshot: {
          id: preLockExistingActive.id,
          version: preLockExistingActive.version,
          status: preLockExistingActive.status,
          storageKey: preLockExistingActive.storageKey,
        },
        draftRevision: env.draftRevision,
      };
    }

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
        rules: {
          orderBy: {
            priority: 'asc',
          },
        },
      },
    });

    const snapshotFlags = flagConfigs.map((config) => {
      const flag = config.flag;
      const rules = config.rules.map((rule) => ({
        id: rule.id,
        priority: rule.priority,
        conditions: rule.conditions as Array<{
          attribute: string;
          operator:
            | 'equals'
            | 'notEquals'
            | 'in'
            | 'notIn'
            | 'startsWith'
            | 'endsWith'
            | 'contains'
            | 'gt'
            | 'gte'
            | 'lt'
            | 'lte'
            | 'exists'
            | 'versionEquals'
            | 'versionGt'
            | 'versionLt'
            | 'versionLte';
          value: unknown;
        }>,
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

    const OWNER_TOKEN = crypto.randomUUID();
    const LOCK_KEY = `publish-lock:${envId}`;
    let lockAcquired = false;
    let lockResult = '';
    const MAX_LOCK_RETRIES = 10;
    let retryCount = 0;
    while (!lockAcquired && retryCount < MAX_LOCK_RETRIES) {
      lockResult = (await this.redisService
        .getClient()
        .eval(LOCK_ACQUIRE_SCRIPT, 1, LOCK_KEY, OWNER_TOKEN, 300)) as string;
      if (lockResult && lockResult === 'OK') {
        await this.redisService.getClient().expire(LOCK_KEY, 300);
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

    const existingActive = await this.prisma.publishedSnapshot.findFirst({
      where: {
        environmentId: env.id,
        status: 'ACTIVE',
      },
      select: {
        id: true,
        version: true,
        status: true,
        draftRevision: true,
        storageKey: true,
      },
    });
    if (
      existingActive &&
      existingActive.status === 'ACTIVE' &&
      existingActive.draftRevision === env.draftRevision
    ) {
      await this.releasePublishLock(envId, OWNER_TOKEN);
      return {
        success: true,
        publishedSnapshot: {
          id: existingActive.id,
          version: existingActive.version,
          status: existingActive.status,
          storageKey: existingActive.storageKey,
        },
        draftRevision: env.draftRevision,
      };
    }

    const maxVersionRow = await this.prisma.publishedSnapshot.findFirst({
      where: {
        environmentId: env.id,
      },
      select: { version: true },
      orderBy: { version: 'desc' },
    });
    const newVersion = (maxVersionRow?.version ?? 0) + 1;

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
        const freshVersion = (freshMax?.version ?? 0) + 1;
        try {
          pendingSnapshot = await this.prisma.publishedSnapshot.create({
            data: {
              organizationId: resolvedOrgId,
              projectId: projId,
              environmentId: env.id,
              version: freshVersion,
              status: 'PENDING',
              storageKey: `snapshots/${env.id}/${freshVersion}.json`,
              checksum: createHash('sha256')
                .update(Buffer.from(JSON.stringify({ flags: [] })))
                .digest('hex'),
              sizeBytes: 0,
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
            await this.releasePublishLock(envId, OWNER_TOKEN);
            const consistentStorageKey = pendingSnapshot!.storageKey;
            return {
              success: false,
              publishedSnapshot: {
                id: '',
                version: newVersion,
                status: 'FAILED',
                storageKey: consistentStorageKey,
              },
              draftRevision: env.draftRevision,
            };
          } else {
            throw retryError;
          }
        }
      } else {
        await this.releasePublishLock(envId, OWNER_TOKEN);
        throw createError;
      }
    }

    if (pendingSnapshot === null) {
      await this.releasePublishLock(envId, OWNER_TOKEN);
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
      await this.prisma.publishedSnapshot.update({
        where: { id: pendingSnapshot.id },
        data: {
          status: 'FAILED',
          failureCode: 'R2_UPLOAD_FAILED',
        },
      });
      await this.releasePublishLock(envId, OWNER_TOKEN);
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

    await this.prisma.$transaction(async (tx) => {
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
    });

    let pointerUpdateResult: [number, number];
    try {
      const client = this.redisService.getClient();
      pointerUpdateResult = (await client.eval(
        POINTER_WATERMARK_SCRIPT,
        2,
        `active-snapshot:${envId}`,
        `active-snapshot-wm:${envId}`,
        pendingSnapshot.storageKey,
        pendingSnapshot.version,
      )) as [number, number];
    } catch (error) {
      this.logger.error(
        { err: error, envId, storageKey: pendingSnapshot.storageKey },
        'Redis pointer update failed',
      );

      await this.releasePublishLock(envId, OWNER_TOKEN);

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
    this.logger.info({
      pointerUpdateResult,
      envId,
      version: pendingSnapshot.version,
    });
    if (
      !Array.isArray(pointerUpdateResult) ||
      pointerUpdateResult.length !== 2 ||
      !Number.isInteger(pointerUpdateResult[0]) ||
      !Number.isInteger(pointerUpdateResult[1]) ||
      pointerUpdateResult[0] !== 0
    ) {
      await this.releasePublishLock(envId, OWNER_TOKEN);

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
    try {
      return {
        success: true,
        publishedSnapshot: {
          id: pendingSnapshot.id,
          version: pendingSnapshot.version,
          status: 'ACTIVE',
          storageKey: pendingSnapshot.storageKey,
        },
        draftRevision: env.draftRevision,
      };
    } finally {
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
