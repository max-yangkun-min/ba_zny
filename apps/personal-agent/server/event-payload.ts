
export interface EventReferences {
  connectionId?: string;
  appId?: string;
  subscriptionId?: string;
  threadId?: string;
  replyToMessageId?: string;
  rootMessageId?: string;
  /** Display names from the source; the IDs stay authoritative. */
  senderName?: string;
  chatName?: string;
}

export interface PersonalMessageSource {
  messageId: string; chatId?: string; senderId?: string; chatType?: string; chatName?: string; senderName?: string;
}
export interface InboundEvent extends EventReferences {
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
  conversionErrors?: unknown[];
  personalMessages?: PersonalMessageSource[];
  fragment?: { messageId: string; index: number; total: number };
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
  connection_id?: string;
  app_id?: string;
  subscription_id?: string;
  thread_id?: string;
  reply_to_message_id?: string;
  root_message_id?: string;
  sender_name?: string;
  chat_name?: string;
  raw?: unknown;
  conversionErrors?: unknown[];
  personalMessages?: PersonalMessageSource[];
  fragment?: { messageId: string; index: number; total: number };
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
    ...eventReferences({
      connectionId: input.connection_id, appId: input.app_id, subscriptionId: input.subscription_id,
      threadId: input.thread_id, replyToMessageId: input.reply_to_message_id,
      rootMessageId: input.root_message_id,
      senderName: input.sender_name, chatName: input.chat_name,
    }),
    raw: input.conversionErrors?.length ? { _pa_original: input.raw ?? {}, conversionErrors: input.conversionErrors } : input.raw ?? {},
    ...(input.conversionErrors?.length ? { conversionErrors: input.conversionErrors } : {}),
    ...(input.personalMessages ? { personalMessages: input.personalMessages } : {}),
  };
}

const referenceKeys = ['connectionId', 'appId', 'subscriptionId', 'threadId', 'replyToMessageId', 'rootMessageId', 'senderName', 'chatName'] as const;

/** Keep only bounded public identifiers and names, including when reading persisted rows. */
export function eventReferences(input: unknown): EventReferences {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const value = input as Record<string, unknown>;
  return Object.fromEntries(referenceKeys.flatMap(key => {
    const item = value[key];
    if (typeof item !== 'string' || !item.length || item.length > 200) return [];
    if (key === 'appId' && !/^[A-Za-z0-9_-]+$/.test(item)) return [];
    if (key === 'connectionId' && !/^[A-Za-z0-9_.:-]+$/.test(item)) return [];
    return [[key, item]];
  }));
}

// Reserved storage metadata is built from validated top-level fields. An
// arbitrary upstream raw payload cannot inject identifiers into Agent Context.
export function storedEventRaw(event: InboundEvent, verifiedPlace = false, ownerInput = false): unknown {
  const references = eventReferences(event);
  const metadata = { ...(event.personalMessages ? { _pa_personal_messages: event.personalMessages } : {}),
    ...(event.fragment ? { _pa_fragment: event.fragment } : {}),
    ...(event.conversionErrors?.length ? { conversionErrors: event.conversionErrors } : {}),
    _pa_event_references: references, _pa_verified_place: verifiedPlace, _pa_owner_input: verifiedPlace && ownerInput };
  if (!event.raw || typeof event.raw !== 'object' || Array.isArray(event.raw)) {
    return Object.keys(references).length || event.personalMessages || event.fragment || event.conversionErrors?.length ? { _pa_event_payload: event.raw ?? {}, ...metadata } : event.raw ?? {};
  }
  const { _pa_event_references: _ignored, _pa_verified_place: _ignoredProof, _pa_owner_input: _ignoredOwner, _pa_personal_messages: _ignoredMessages, _pa_fragment: _ignoredFragment, conversionErrors: _ignoredErrors, ...payload } = event.raw as Record<string, unknown>;
  return { ...payload, ...metadata };
}

export function storedEventReferences(raw: unknown): EventReferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return eventReferences((raw as Record<string, unknown>)._pa_event_references);
}
