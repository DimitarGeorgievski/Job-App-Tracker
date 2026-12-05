import type { AuthEvent } from '../evaluator-auth-event';

export type RedisStreamMessage = [string, string[] | null];

export type RedisStreamResponse = [string, RedisStreamMessage[]][];

export interface RedisAutoClaimResponse {
  nextCursor: string;
  messages: RedisStreamMessage[];
}

export interface ConsumedAuthEvent {
  messageId: string;
  event: AuthEvent;
}

export interface ReclaimedAuthEvents {
  events: ConsumedAuthEvent[];
  nextCursor: string;
  quarantined: Array<{ messageId: string; reason: string }>;
}

export interface DLQMessage {
  messageId: string;
  source: string;
  consumerGroup: string;
  originalMessageId?: string;
  eventId?: string;
  quarantinedAt?: string;
  reason?: string;
  originalFields: string[];
  originalFieldsRaw?: string;
  additionalFields?: Record<string, string>;
}
