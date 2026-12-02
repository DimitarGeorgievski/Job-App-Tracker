import { Injectable } from '@nestjs/common';
import { PrismaService } from '../platform/database/prisma.service';
import { AuthEvent } from './evaluator-auth-event';

@Injectable()
export class AuthEventPersistenceService {
  constructor(private readonly prisma: PrismaService) {}

  async persist(event: AuthEvent): Promise<void> {
    await this.prisma.sdkAuthenticationLog.upsert({
      where: { eventId: event.eventId },
      create: {
        eventId: event.eventId,
        keyId: event.keyId,
        organizationId: event.organizationId,
        success: event.success,
        reason: event.reason,
        createdAt: event.createdAt,
      },
      update: {},
    });
  }
}
