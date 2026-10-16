
export interface InboundEvent {
  eventUid: string;
  deliveryId: string | null;
  accountId: string;
  platform: string;
  chatId: string;
  chatType: 'p2p' | 'group' | 'unknown';
  messageId: string;
  senderId: string;
  content: string;
  origin: 'live' | 'catchup' | 'bootstrap' | 'legacy_unknown';
  occurredAtMs: number;
  observedAtMs: number;
  type: string;
  mentionsMe: boolean;
  raw: unknown;
}

export interface EventPayload {
  source?: string;
  event_uid?: string;
  delivery_id?: string | null;
  account_id: string;
  platform: string;
  chat_id: string;
  chat_type: 'p2p' | 'group' | 'unknown';
  message_id: string;
  sender_id: string;
  content: string;
  origin: 'live' | 'catchup' | 'bootstrap' | 'legacy_unknown';
  occurred_at_ms: number;
  observed_at_ms: number;
  type: string;
  mentions_me: boolean;
  raw?: unknown;
}

export function toInboundEvent(input: EventPayload): InboundEvent | null {
  if (!input.message_id) return null;
  const source = input.source?.trim();
  const eventUid = input.event_uid || (source ? `push:${source}:${input.message_id}` : input.message_id);
  return {
    eventUid,
    deliveryId: input.delivery_id ?? null,
    accountId: input.account_id,
    platform: input.platform,
    chatId: input.chat_id,
    chatType: input.chat_type,
    messageId: input.message_id,
    senderId: input.sender_id,
    content: input.content,
    origin: input.origin,
    occurredAtMs: input.occurred_at_ms,
    observedAtMs: input.observed_at_ms,
    type: input.type,
    mentionsMe: input.mentions_me,
    raw: input.raw ?? {},
  };
}
