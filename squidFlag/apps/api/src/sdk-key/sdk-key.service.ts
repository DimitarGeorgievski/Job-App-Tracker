import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'crypto';
import { AppEnv } from 'src/platform/config/env.schema';
import { APP_ENV } from 'src/platform/config/app-env.token';
import { PrismaService } from '../platform/database/prisma.service';

@Injectable()
export class SdkKeyService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  async createKey(
    organizationId: string,
    actorUserId: string,
    projectId?: string,
    environmentId?: string,
    expiresAt?: Date,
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

    await this.prisma.$transaction(async (tx) => {
      const key = await tx.sdkKey.create({
        data: {
          id: randomUUID(),
          organizationId,
          keyId,
          secretHash,
          version: 1,
          projectId: projectId ?? null,
          environmentId: environmentId ?? null,
          expiresAt,
          createdByUserId: actorUserId,
        },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: key.id,
          event: 'CREATE',
          payload: {
            keyId: key.keyId,
            organizationId: key.organizationId,
            projectId: key.projectId,
            environmentId: key.environmentId,
            secretHash: key.secretHash,
            version: key.version,
            expiresAt: key.expiresAt?.toISOString() ?? null,
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          actorUserId,
          actorLabel: `sdk-key-service:${actorUserId}`,
          action: 'SDK_KEY_CREATE',
          targetType: 'SDK_KEY',
          targetId: key.id,
          metadata: {
            keyId: key.keyId,
            version: 1,
            projectId: key.projectId,
            environmentId: key.environmentId,
            expiresAt: key.expiresAt?.toISOString() ?? null,
          },
        },
      });
    });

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

    const userOrgs = memberships.map((membership) => membership.organizationId);
    const accessibleOrgs = organizationId
      ? userOrgs.filter((id) => id === organizationId)
      : userOrgs;

    const where: {
      organizationId: { in: string[] };
      projectId?: string;
      environmentId?: string;
    } = {
      organizationId: { in: accessibleOrgs },
    };

    if (projectId) {
      where.projectId = projectId;
    }

    if (environmentId) {
      where.environmentId = environmentId;
    }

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
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return keys.map((key) => ({
      id: key.id,
      keyId: key.keyId,
      scope: this.determineScope(
        key.projectId ?? undefined,
        key.environmentId ?? undefined,
      ),
      organizationId: key.organizationId,
      projectId: key.projectId ?? undefined,
      environmentId: key.environmentId ?? undefined,
      version: key.version,
      isActive: key.revokedAt === null,
      expiresAt: key.expiresAt,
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

    await this.prisma.$transaction(async (tx) => {
      const revokeResult = await tx.sdkKey.updateMany({
        where: {
          id: currentKey.id,
          version: currentKey.version,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      });

      if (revokeResult.count !== 1) {
        throw new NotFoundException(
          'Key was modified, revoked, or rotated by another request',
        );
      }

      const newKey = await tx.sdkKey.create({
        data: {
          id: randomUUID(),
          organizationId: currentKey.organizationId,
          keyId: newKeyId,
          projectId: currentKey.projectId,
          environmentId: currentKey.environmentId,
          secretHash: newSecretHash,
          version: newVersion,
          expiresAt: currentKey.expiresAt,
          createdByUserId: actorUserId,
        },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: currentKey.id,
          event: 'REVOKE',
          payload: {
            keyId: currentKey.keyId,
            organizationId: currentKey.organizationId,
            projectId: currentKey.projectId,
            environmentId: currentKey.environmentId,
            version: currentKey.version,
            expiresAt: currentKey.expiresAt?.toISOString() ?? null,
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 2,
        },
      });

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: newKey.id,
          event: 'ACTIVATE',
          payload: {
            newKeyId: newKey.keyId,
            organizationId: newKey.organizationId,
            projectId: newKey.projectId,
            environmentId: newKey.environmentId,
            newSecretHash: newKey.secretHash,
            newVersion: newKey.version,
            expiresAt: newKey.expiresAt?.toISOString() ?? null,
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 1,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: currentKey.organizationId,
          actorUserId,
          actorLabel: `sdk-key-service:${actorUserId}`,
          action: 'SDK_KEY_ROTATE',
          targetType: 'SDK_KEY',
          targetId: newKey.id,
          metadata: {
            oldKeyId: currentKey.keyId,
            oldVersion: currentKey.version,
            newKeyId: newKey.keyId,
            newVersion: newKey.version,
            projectId: newKey.projectId,
            environmentId: newKey.environmentId,
            expiresAt: newKey.expiresAt?.toISOString() ?? null,
          },
        },
      });
    });

    return { newKeyId, newSecret, newVersion };
  }

  async revokeKey(
    keyId: string,
    actorUserId: string,
  ): Promise<{ success: boolean }> {
    const key = await this.prisma.sdkKey.findUnique({
      where: { keyId },
    });

    if (!key || key.revokedAt !== null) {
      return { success: false };
    }

    return this.prisma.$transaction(async (tx) => {
      const revokedAt = new Date();
      const revokeResult = await tx.sdkKey.updateMany({
        where: {
          id: key.id,
          version: key.version,
          revokedAt: null,
        },
        data: {
          revokedAt: revokedAt,
        },
      });

      if (revokeResult.count !== 1) {
        return { success: false };
      }

      await tx.sdkKeyOutbox.create({
        data: {
          keyId: key.id,
          event: 'REVOKE',
          payload: {
            keyId: key.keyId,
            organizationId: key.organizationId,
            projectId: key.projectId,
            environmentId: key.environmentId,
            version: key.version,
            expiresAt: key.expiresAt?.toISOString() ?? null,
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 3,
          version: 2,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId: key.organizationId,
          actorUserId,
          actorLabel: `sdk-key-service:${actorUserId}`,
          action: 'SDK_KEY_REVOKE',
          targetType: 'SDK_KEY',
          targetId: key.id,
          metadata: {
            keyId: key.keyId,
            version: key.version,
            projectId: key.projectId,
            environmentId: key.environmentId,
            revokedAt: revokedAt.toISOString(),
          },
        },
      });

      return { success: true };
    });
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
        expiresAt: true,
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
      expiresAt: key.expiresAt,
    };
  }
}
