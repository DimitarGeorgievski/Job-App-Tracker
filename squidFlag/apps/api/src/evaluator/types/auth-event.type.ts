import { type SdkAuthenticationReason } from '../evaluator-auth-event';

export interface AuthEvent {
  eventId: string;
  keyId: string | null;
  organizationId: string | null;
  success: boolean;
  reason: SdkAuthenticationReason | null;
  createdAt: string;
}
