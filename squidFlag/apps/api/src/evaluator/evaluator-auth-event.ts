import { randomUUID } from 'node:crypto';

export enum SdkAuthenticationReason {
  INVALID_FORMAT = 'INVALID_FORMAT',
  KEY_NOT_FOUND = 'KEY_NOT_FOUND',
  INVALID_SECRET = 'INVALID_SECRET',
  KEY_REVOKED = 'KEY_REVOKED',
  KEY_EXPIRED = 'KEY_EXPIRED',
  INVALID_METADATA = 'INVALID_METADATA',
  AUTHENTICATION_UNAVAILABLE = 'AUTHENTICATION_UNAVAILABLE',
}

export interface AuthEvent {
  eventId: string;
  keyId: string | null;
  organizationId: string | null;
  success: boolean;
  reason: SdkAuthenticationReason | null;
  createdAt: string;
}

export function generateAuthEvent(
  keyId: string | null,
  organizationId: string | null,
  success: boolean,
  reason: SdkAuthenticationReason | null,
): AuthEvent {
  return {
    eventId: randomUUID(),
    keyId,
    organizationId,
    success,
    reason,
    createdAt: new Date().toISOString(),
  };
}
