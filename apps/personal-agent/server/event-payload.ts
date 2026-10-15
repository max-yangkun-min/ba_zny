/** The event payload accepted by the push endpoint, and its normalization.
 *
 * Kept separate from the route so the shape is documented in one place and the
 * route only has to apply it.
 */

/** One normalized event, as stored and later handed to the assistant. */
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

/** The body shape accepted on the push endpoint, before validation. */
export interface EventPayload {
  /** Caller-supplied source name; half of the replay key. */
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

/** Normalize one validated payload, or return null when it carries no message.
 *
 * `event_uid` is an internal dedupe key, not a caller-facing identity: the push
 * endpoint derives it from the caller's own `source` + `message_id`. Namespacing
 * by source matters because two callers numbering from 1 is normal, and only the
 * pair identifies a message.
 */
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
