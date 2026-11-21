import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../platform/database/prisma.service';
import { Reflector } from '@nestjs/core';
import { SdkKeyService } from './sdk-key.service';

type RequestType = {
  params: { keyId: string };
  orgId: string;
  user: { sub: string };
};

@Injectable()
export class SdkKeyGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
    private readonly sdkKeyService: SdkKeyService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestType>();
    const keyId = request.params?.keyId;

    if (!keyId) return true;

    // 1. Check user is a member of the key's organization
    const membership = await this.prisma.membership.findUnique({
      where: {
        organizationId_userId: {
          organizationId: request.orgId,
          userId: request.user.sub,
        },
      },
    });

    if (!membership) {
      throw new ForbiddenException(
        "User is not a member of the key's organization",
      );
    }

    return true;
  }
}
