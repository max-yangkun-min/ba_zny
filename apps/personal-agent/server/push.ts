/** Per-user event push: `POST /api/push/:token`.
 *
 * The credential is in the path, so a caller only needs the URL — no header, no
 * login, no body wrapper beyond the event itself. The token resolves to exactly
 * one owner, and every event stored through this route carries that owner, so
 * one user's pushes can never surface in another user's list.
 *
 * A stored event is handed to that owner's assistant as an instruction.
 * Delivery is not a decision: the assistant judges whether anything needs doing,
 * and the notice tells it that staying silent is the expected outcome.
 *
 * Response contract, so a caller can retry safely:
 *   200  durably stored, or already stored (a replay is a success, not a conflict)
 *   401  the token is unknown, disabled, or was rotated
 *   400  the body is not a valid event
 *   5xx  storage failed, which is the one case worth retrying
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Engine } from './engine.js';
import { PUSH_CONTEXT_DATA_BYTES, pushDataBytes, pushEventData } from './push-delivery.js';
import { toInboundEvent } from './event-payload.js';

export function registerPush(app: FastifyInstance, engine: Engine) {
  app.post<{ Params: { token: string } }>('/api/push/:token', async (request, reply) => {
    const parsed = eventPayload.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '事件格式不正确' });

    // The token is a long random string; cap the accepted length before hashing
    // so an oversized path cannot be used to spend CPU on every probe.
    const presented = request.params.token ?? '';
    if (!presented || presented.length > 200) return reply.code(401).send({ error: '推送地址无效' });
    const token = engine.store.pushTokenOwner(presented);
    if (!token) return reply.code(401).send({ error: '推送地址无效' });

    const list = 'events' in parsed.data ? parsed.data.events : [parsed.data];
    try {
      let stored = 0;
      let duplicates = 0;
      let skipped = 0;
      for (const item of list) {
        // Null marks an item that failed validation; it is skipped rather than
        // failing the entries that are fine.
        if (!item) { skipped += 1; continue; }
        const event = toInboundEvent(item);
        if (!event) { skipped += 1; continue; }
        const result = engine.store.pushEvent(event, token.owner, item.source!.trim());
        if (result.inserted) stored += 1; else duplicates += 1;
      }
      engine.store.touchPushToken(token.id);
      // Let the planner inspect pending rows now; immature batches remain
      // pending until a later poll after their two-second window.
      if (stored) engine.wake();
      reply.code(200);
      return { stored, duplicates, skipped };
    } catch (error) {
      request.log.error({ message: engine.safeError(error) }, 'push storage failed');
      return reply.code(500).send({ error: '事件入库失败' });
    }
  });
}

/** One pushed event.
 *
 * `source` and `message_id` are the caller's own identifiers and are never
 * interpreted: together they form the replay key, so the same pair pushed twice
 * is stored once. `source` is required because it is half of that key — without
 * it, two unrelated sources numbering from 1 would collide.
 */
const event = z.object({
  source: z.string().trim().min(1).max(200).describe('来源名称，调用方自定义，与 message_id 一起用于去重'),
  message_id: z.string().min(1).max(200).describe('调用方自己的消息 ID'),
  delivery_id: z.string().max(200).nullish(),
  account_id: z.string().max(200).default('push'),
  platform: z.string().max(50).default('push'),
  chat_id: z.string().max(200).default('push'),
  chat_type: z.enum(['p2p', 'group', 'unknown']).default('p2p'),
  sender_id: z.string().max(200).default(''),
  content: z.string().max(64_000).default(''),
  origin: z.enum(['live', 'catchup', 'bootstrap', 'legacy_unknown']).default('live'),
  occurred_at_ms: z.number().int().nonnegative().max(8_640_000_000_000_000).default(0),
  observed_at_ms: z.number().int().nonnegative().max(8_640_000_000_000_000).default(0),
  type: z.string().max(100).default('message.received'),
  mentions_me: z.boolean().default(false),
  raw: z.unknown().refine(value => Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') <= 16_384, 'raw 不能超过 16 KiB').optional(),
}).refine(value => {
  const normalized = toInboundEvent(value);
  return !!normalized && pushDataBytes([pushEventData(value.source, normalized)]) <= PUSH_CONTEXT_DATA_BYTES;
}, '单条事件的序列化内容不能超过 200,000 字节');

/** A batch item is validated on its own so one malformed entry is skipped
 * rather than rejecting the entries that are fine. */
const batchItem = z.union([event, z.unknown().transform(() => null)]);

const eventPayload = z.union([
  event,
  z.object({ events: z.array(batchItem).min(1).max(50) }),
]);

export type PushPayload = z.infer<typeof event>;
