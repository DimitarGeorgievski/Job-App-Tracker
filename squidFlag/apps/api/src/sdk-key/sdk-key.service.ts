import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../platform/database/prisma.service';
import { RedisService } from '../platform/redis/redis.service';
import { createHmac, randomBytes, randomUUID } from 'crypto';
import { AppEnv } from 'src/platform/config/env.schema';
import { APP_ENV } from 'src/platform/config/app-env.token';

@Injectable()
export class SdkKeyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  async createKey(
    organizationId: string,
    actorUserId: string,
    projectId?: string,
    environmentId?: string,
  ): Promise<{
    keyId: string;
    secret: string;
    version: number;
  }> {
    const secret = randomBytes(32).toString('hex');
    const keyId = 'sk_' + randomBytes(16).toString('hex');

    const secretHash = createHmac('sha256', this.env.SDK_KEY_PEPPER)
      .update(secret)
      .digest('hex');

    const _sdkKey = await this.prisma.$transaction(async (tx) => {
      const createData = {
        id: randomUUID(),
        organizationId,
        keyId,
        secretHash,
        version: 1,
        ...(projectId !== undefined && { projectId: projectId }),
        ...(environmentId !== undefined && { environmentId: environmentId }),
        createdByUserId: actorUserId,
      };
      const key = await tx.sdkKey.create({
        data: createData,
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: key.id,
          event: 'CREATE' as const,
          payload: JSON.stringify({
            event: 'CREATE',
            keyId,
            organizationId,
            projectId: key.projectId,
            environmentId: key.environmentId,
            secretHash,
            version: 1,
          }),
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });

      return key;
    });

    try {
      const redis = this.redisService.getClient();
      await redis.hset(`sdk-key:${keyId}`, {
        secretHash,
        version: '1',
        organizationId,
        projectId: projectId || '',
        environmentId: environmentId || '',
      });
    } catch {
      // outbox will reconcile
    }

    return { keyId, secret, version: 1 };
  }

  async listKeys(
    userId: string,
    organizationId?: string,
    projectId?: string,
    environmentId?: string,
  ): Promise<
    {
      id: string;
      keyId: string;
      scope: string;
      organizationId: string;
      projectId?: string;
      environmentId?: string;
      version: number;
      isActive: boolean;
    }[]
  > {
    const memberships = await this.prisma.membership.findMany({
      where: { userId },
      select: { organizationId: true },
    });
    const userOrgs = memberships.map((m) => m.organizationId);

    const where: {
      organizationId: { in: string[] };
      projectId?: string;
      environmentId?: string;
    } = { organizationId: { in: userOrgs } };
    if (projectId) where.projectId = projectId;
    if (environmentId) where.environmentId = environmentId;

    const keys = await this.prisma.sdkKey.findMany({
      where,
      select: {
        id: true,
        keyId: true,
        organizationId: true,
        projectId: true,
        environmentId: true,
        version: true,
        revokedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return keys.map((key) => ({
      id: key.id,
      keyId: key.keyId,
      scope: key.projectId || key.environmentId ? 'project' : 'organization',
      organizationId: key.organizationId,
      projectId: key.projectId ?? undefined,
      environmentId: key.environmentId ?? undefined,
      version: key.version,
      isActive: key.revokedAt === null,
    }));
  }

  private determineScope(projectId?: string, environmentId?: string): string {
    if (environmentId) return 'environment';
    if (projectId) return 'project';
    return 'organization';
  }

  async rotateKey(
    keyId: string,
    actorUserId: string,
  ): Promise<{
    newKeyId: string;
    newSecret: string;
    newVersion: number;
  }> {
    const currentKey = await this.prisma.sdkKey.findUnique({
      where: { keyId },
    });

    if (!currentKey || currentKey.revokedAt !== null) {
      throw new NotFoundException('Key is already revoked or not found');
    }

    const newSecret = randomBytes(32).toString('hex');
    const newSecretHash = createHmac('sha256', this.env.SDK_KEY_PEPPER)
      .update(newSecret)
      .digest('hex');
    const newKeyId = 'sk_' + randomBytes(16).toString('hex');
    const newVersion = currentKey.version + 1;

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.sdkKey.update({
        where: { id: currentKey.id },
        data: { revokedAt: new Date(), version: currentKey.version },
      });

      const newKey = await tx.sdkKey.create({
        data: {
          id: randomUUID(),
          organizationId: currentKey.organizationId,
          keyId: newKeyId,
          projectId: currentKey.projectId,
          environmentId: currentKey.environmentId,
          secretHash: newSecretHash,
          version: newVersion,
          createdByUserId: actorUserId,
        },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: newKey.id,
          event: 'REVOKE' as const,
          payload: JSON.stringify({
            event: 'REVOKE',
            oldKeyId: keyId,
            organizationId: currentKey.organizationId,
            projectId: currentKey.projectId,
            environmentId: currentKey.environmentId,
            version: currentKey.version,
          }),
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: newKey.id,
          event: 'ACTIVATE' as const,
          payload: JSON.stringify({
            event: 'ACTIVATE',
            newKeyId,
            organizationId: currentKey.organizationId,
            projectId: currentKey.projectId,
            environmentId: currentKey.environmentId,
            newSecretHash,
            newVersion,
          }),
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });

      return { newKey, currentKey };
    });

    try {
      const redis = this.redisService.getClient();
      await redis.hset(`sdk-key:${newKeyId}`, {
        secretHash: newSecretHash,
        version: newVersion.toString(),
        organizationId: result.newKey.organizationId,
        projectId: result.newKey.projectId ?? '',
        environmentId: result.newKey.environmentId ?? '',
      });
      await redis.sadd('sdk-key-revoked', keyId);
    } catch {
      // outbox will reconcile
    }

    return { newKeyId, newSecret, newVersion };
  }

  async revokeKey(
    keyId: string,
    _actorUserId: string,
  ): Promise<{ success: boolean }> {
    const key = await this.prisma.sdkKey.findUnique({
      where: { keyId },
    });

    if (!key || key.revokedAt !== null) {
      return { success: false };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.sdkKey.update({
        where: { id: key.id },
        data: { revokedAt: new Date() },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: key.id,
          event: 'REVOKE' as const,
          payload: JSON.stringify({
            event: 'REVOKE',
            keyId: key.keyId,
            organizationId: key.organizationId,
            projectId: key.projectId,
            environmentId: key.environmentId,
          }),
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });
    });

    try {
      const redis = this.redisService.getClient();
      await redis.sadd('sdk-key-revoked', keyId);
    } catch {
      // outbox will reconcile
    }

    return { success: true };
  }

  async getKey(keyId: string) {
    const key = await this.prisma.sdkKey.findUnique({
      where: { keyId },
      select: {
        id: true,
        keyId: true,
        organizationId: true,
        projectId: true,
        environmentId: true,
        version: true,
        revokedAt: true,
      },
    });

    if (!key) {
      throw new NotFoundException('SDK key not found');
    }

    return {
      id: key.id,
      keyId: key.keyId,
      scope: this.determineScope(
        key.projectId ?? undefined,
        key.environmentId ?? undefined,
      ),
      organizationId: key.organizationId,
      projectId: key.projectId,
      environmentId: key.environmentId,
      version: key.version,
      isActive: key.revokedAt === null,
    };
  }
}
