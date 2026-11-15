import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Engine } from './engine.js';
import { InvalidTextError } from './store.js';
import { PUSH_CONTEXT_DATA_BYTES, pushDataBytes, pushEventData, pushProjectionFits } from './push-delivery.js';
import { toInboundEvent } from './event-payload.js';
import { currentManagedAuthorization, managedPushState, managedPushIdentity, matchesPushIdentity } from './managed-push.js';
import { isOwnerFeishuInput } from './owner-input.js';
import type { ConnectorAuthorization } from '@blade-hq/agent-client';
import { cardActionEvent } from './feishu-rendering.js';
import { personalPushEvents } from './personal-push.js';
import type { InboundEvent } from './event-payload.js';
import { FeishuBotError } from './feishu-bots.js';

export function registerPush(app: FastifyInstance, engine: Engine) {
  app.post<{ Params: { token: string } }>('/api/push/feishu-bot/:token', async (request, reply) => {
    try { return await engine.feishuBots.receive(request.params.token, request.body); }
    catch (error) {
      if (error instanceof FeishuBotError) return reply.code(error.code === 'NOT_FOUND' ? 401 : error.code === 'BAD_REQUEST' ? 400 : 503).send({ error: error.message });
      if (error instanceof z.ZodError || error instanceof InvalidTextError) return reply.code(400).send({ error: '机器人消息格式不正确' });
      request.log.error({ message: engine.safeError(error) }, 'bot push storage failed');
      return reply.code(503).send({ error: '机器人消息暂未保存，请重试' });
    }
  });
  app.post<{ Params: { token: string } }>('/api/push/:token', async (request, reply) => {
    const parsed = eventPayload.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '事件格式不正确' });

    const presented = request.params.token ?? '';
    if (!presented || presented.length > 200) return reply.code(401).send({ error: '推送地址无效' });
    const token = engine.store.pushTokenOwner(presented);
    if (!token) return reply.code(401).send({ error: '推送地址无效' });

    const list = 'events' in parsed.data ? parsed.data.events : [parsed.data];
    const managed = engine.store.managedPushToken(token.owner,token.id);
    let authorization: ConnectorAuthorization | undefined;
    if (managed) {
      const current = await currentManagedAuthorization(engine,token.owner,managed.connector_name);
      authorization = current;
      const state = managedPushState(current,managed.connection_id,Boolean(managed.bound));
      if(state==='disconnected') { engine.store.deleteManagedPushToken(token.owner,managed.connection_id); return reply.code(410).send({error:'此连接已移除或更换'}); }
      if(state!=='enabled') return reply.code(503).send({error:state==='paused'?'向助手推送已暂停，请稍后重试':'连接状态待核验，请稍后重试'});
      const identity = managedPushIdentity(current);
      if (!identity || identity.platform !== managed.platform) return reply.code(503).send({error:'连接身份待核验，请稍后重试'});
      if(list.some(item=>item && !matchesPushIdentity(identity,item))) return reply.code(400).send({error:'事件不属于此连接'});
    }
    if (!managed && list.some(item=>item && !pushProjectionFits(item.source,[pushEventData(item.source,toInboundEvent(item)!)]))) return reply.code(400).send({error:'单条事件的模型投影超出预算'});
    const handled = new Set<PushPayload>();
    if (managed?.platform === 'feishu' && authorization) for (const item of list) {
      if (!item) continue;
      try {
        if (item.type === 'card.action.trigger' && !cardActionEvent.safeParse(item).success) return reply.code(400).send({error:'点击事件格式不正确'});
        if (await engine.feishuForwarding.receive(token.owner, authorization, item)) handled.add(item);
        else if (item.type === 'card.action.trigger') return reply.code(400).send({error:'找不到原提问消息'});
      } catch (error) {
        const message=engine.safeError(error);
        return reply.code(/只有本人|原私聊|点击|会话已结束|已回答|已结束/.test(message) ? 400 : 503).send({error:message});
      }
    }
    // Conversion and final budget checks run after identity validation and before ACK.
    const personalSeen = (item:PushPayload) => engine.store.get("SELECT id FROM channel_events WHERE owner=? AND push_source=? AND message_id=? LIMIT 1",token.owner,item.source,item.message_id);
    const prepared = new Map<PushPayload, InboundEvent[]>();
    const replayed = new Set<PushPayload>();
    try {
      if (managed?.platform === 'feishu') for (const item of list) {
        if (!item || handled.has(item) || !['message.personal','message.personal_digest'].includes(item.type)) continue;
        if (personalSeen(item)) {
          replayed.add(item);continue;
        }
        prepared.set(item, await personalPushEvents(engine, token.owner, item));
      }
    } catch(error) { return reply.code(503).send({error:engine.safeError(error)}); }
    try {
      let stored = handled.size;
      let duplicates = 0;
      let skipped = 0;
      engine.store.transaction(() => {
        for (const item of list) {
          if (item && handled.has(item)) continue;
          if (item && replayed.has(item)) { duplicates += 1; continue; }
          if (!item) { skipped += 1; continue; }
          if (prepared.has(item) && personalSeen(item)) { duplicates += 1; continue; }
          const events = prepared.get(item) ?? [toInboundEvent(item)].filter((event): event is InboundEvent => !!event);
          if (!events.length) { skipped += 1; continue; }
          for (const event of events) {
            const result = engine.store.pushEvent(event, token.owner, item.source!.trim(), Boolean(managed), Boolean(managed) && isOwnerFeishuInput(authorization, item));
            if (result.inserted) stored += 1; else duplicates += 1;
          }
        }
      });
      engine.store.touchPushToken(token.id);
      if (stored) engine.wake();
      reply.code(200);
      return { stored, duplicates, skipped };
    } catch (error) {
      if (error instanceof InvalidTextError) return reply.code(400).send({ error: error.message });
      request.log.error({ message: engine.safeError(error) }, 'push storage failed');
      return reply.code(500).send({ error: '事件入库失败' });
    }
  });
}

const rawMessage = z.unknown().refine(value => Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') <= 16_384, 'raw 不能超过 16 KiB');
const personalItem = z.object({
  message_id: z.string().max(200), chat_id: z.string().max(200).optional(), chat_type: z.string().optional(),
  sender_id: z.string().max(200).optional(), sender_name: z.string().max(200).optional(), chat_name: z.string().max(200).optional(),
  content: z.string().optional(), raw: rawMessage.optional(), raw_omitted: z.string().optional(),
  reference_scope: z.object({ connection_id: z.string(), app_id: z.string() }).optional(),
  conversionErrors: z.array(z.unknown()).optional(),
});
const event = z.object({
  source: z.string().trim().min(1).max(200).describe('来源名称，调用方自定义，与 message_id 一起用于去重'),
  message_id: z.string().min(1).max(200).describe('调用方自己的消息 ID'),
  delivery_id: z.string().max(200).nullish(),
  connection_id: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  app_id: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
  subscription_id: z.string().min(1).max(200).optional(),
  thread_id: z.string().min(1).max(200).optional(),
  reply_to_message_id: z.string().min(1).max(200).optional(),
  root_message_id: z.string().min(1).max(200).optional(),
  account_id: z.string().max(200).default('push'),
  platform: z.string().max(50).default('push'),
  chat_id: z.string().max(200).default('push'),
  chat_type: z.enum(['p2p', 'group', 'unknown']).default('unknown'),
  sender_id: z.string().max(200).default(''),
  sender_name: z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional().describe('发信人显示名称，可选；用户规则按人名匹配时使用'),
  chat_name: z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional().describe('群名称，可选'),
  content: z.string().max(64_000).default(''),
  origin: z.enum(['live', 'catchup', 'bootstrap', 'legacy_unknown']).default('live'),
  occurred_at_ms: z.number().int().nonnegative().max(8_640_000_000_000_000).default(0),
  observed_at_ms: z.number().int().nonnegative().max(8_640_000_000_000_000).default(0),
  type: z.string().max(100).default('message.received'),
  mentions_me: z.boolean().default(false),
  raw: rawMessage.optional(),
  recipient_type: z.string().optional(),
  reference_scope: z.object({connection_id:z.string(),app_id:z.string()}).optional(),
  action: cardActionEvent.shape.action.optional(),
  raw_omitted: z.string().optional(),
  items: z.array(personalItem).optional(),
  conversionErrors: z.array(z.unknown()).optional(),
}).refine(value => {
  if (value.platform === 'feishu' && ['message.personal','message.personal_digest'].includes(value.type)) return true;
  const normalized = toInboundEvent(value);
  return !!normalized && pushDataBytes([pushEventData(value.source, normalized)]) <= PUSH_CONTEXT_DATA_BYTES;
}, '单条事件的序列化内容不能超过 200,000 字节');

const batchItem = z.union([event, z.unknown().transform(() => null)]);

const eventPayload = z.union([
  event,
  z.object({ events: z.array(batchItem).min(1).max(50) }),
]);

export type PushPayload = z.infer<typeof event>;
