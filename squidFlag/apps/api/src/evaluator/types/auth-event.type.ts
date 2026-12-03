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
