import { cardActionEvent, questionMessage, selectedCardAnswer, textParts } from './feishu-rendering.js';
import type { CardActionEvent } from './feishu-rendering.js';
import { currentFeishuOffice, readAuthorization } from './managed-push.js';
import { feishuBotOwner } from './owner-input.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { BladeApiError } from '@blade-hq/agent-client';
import type { ConnectorAuthorizationOptions, FeishuBotConnection, FeishuBotAuthorizationAction } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import { hash } from './store.js';
import { z } from 'zod';
import { freezeInputTime } from './input-time.js';
import { queueUserInput } from './user-input.js';
import { convertBotInput } from './feishu-message-provider.js';
import { feishuSourceContext } from './feishu-source.js';
import type { Attachment, UserMessage } from '../shared/types.js';
import type { FeishuBotOperationResult, FeishuBotReceipt } from '@blade-hq/agent-client';

export const BOT_CAPABILITIES = ['bot_receive_p2p', 'bot_receive_at', 'bot_send'];
export class FeishuBotError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'CONFLICT' | 'BAD_REQUEST', message: string) { super(message); }
}
export interface BotBinding {
  id: string; owner: string; assistant_id: string; create_request_id: string;
  connection_id: string | null; app_id: string | null;
  status: 'connecting' | 'active' | 'paused' | 'disconnected';
  token_hash: string; token_secret: string; bound: number; error: string | null;
  pending_action: 'pause' | 'disconnect' | null; next_attempt: number; time_zone: string;
}
export interface BotInput {
  id: string; owner: string; binding_id: string; assistant_id: string; connection_id: string;
  app_id: string; chat_id: string; message_id: string; payload: string; received_at: string; time_zone: string;
  converted: string | null; command_id: string | null; status: string;
  attempts?: number;
}
interface PendingBotInput extends BotInput {
  existing_command: string | null;
  question_id: string | null;
  question_payload: string | null;
  source_sender: string | null;
  source_owner_input: number | null;
  needs_identity: number;
}
const identityRetryMs = [5000, 10000, 20000, 40000, 60000];
const identityError = '暂时无法核验飞书消息的发送者身份，请稍后重试。';
interface BotOutput {
  id: string; owner: string; input_id: string; publication_id: string; part: number;
  payload: string; status: string; operation_id: string | null; remote_message_id: string | null;
}
const botEvent = z.object({
  type: z.literal('message.received').default('message.received'),
  platform: z.literal('feishu'), recipient_type: z.literal('bot'),
  connection_id: z.string().min(1), app_id: z.string().min(1), message_id: z.string().min(1),
  chat_id: z.string().min(1), chat_type: z.enum(['p2p', 'group']), sender_id: z.string().min(1),
  mentions_bot: z.boolean().optional(), raw: z.object({ message_id: z.string(), chat_id: z.string(), content: z.string(), message_type: z.string() }).passthrough(),
  raw_event: z.unknown().optional(),
  reference_scope: z.object({ connection_id: z.string(), app_id: z.string() }),
}).passthrough();

export class FeishuBots {
  private operations = new Map<string, Promise<unknown>>();
  private processing?: Promise<void>;
  constructor(readonly engine: Engine) {
    engine.store.db.exec(`CREATE TABLE IF NOT EXISTS feishu_bot_bindings(
      id TEXT PRIMARY KEY,owner TEXT NOT NULL,assistant_id TEXT NOT NULL,create_request_id TEXT NOT NULL,
      connection_id TEXT UNIQUE,app_id TEXT,status TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,
      token_secret TEXT NOT NULL,bound INTEGER NOT NULL DEFAULT 0,error TEXT,pending_action TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,time_zone TEXT NOT NULL DEFAULT 'UTC',
      UNIQUE(owner,create_request_id));
      CREATE UNIQUE INDEX IF NOT EXISTS feishu_bot_assistant ON feishu_bot_bindings(assistant_id) WHERE status<>'disconnected';
      CREATE TABLE IF NOT EXISTS feishu_bot_inputs(
        id TEXT PRIMARY KEY,owner TEXT NOT NULL,binding_id TEXT NOT NULL,assistant_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,app_id TEXT NOT NULL,chat_id TEXT NOT NULL,message_id TEXT NOT NULL,
        payload TEXT NOT NULL,received_at TEXT NOT NULL,time_zone TEXT NOT NULL DEFAULT 'UTC',converted TEXT,command_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',error TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(connection_id,message_id));
      CREATE TABLE IF NOT EXISTS feishu_bot_outputs(
        id TEXT PRIMARY KEY,owner TEXT NOT NULL,input_id TEXT NOT NULL,publication_id TEXT NOT NULL,
        part INTEGER NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
        remote_message_id TEXT,operation_id TEXT,error TEXT,next_attempt INTEGER NOT NULL DEFAULT 0,
        UNIQUE(publication_id,part));
      CREATE INDEX IF NOT EXISTS feishu_bot_outputs_remote ON feishu_bot_outputs(remote_message_id) WHERE remote_message_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS feishu_bot_inputs_due ON feishu_bot_inputs(next_attempt) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS feishu_bot_inputs_command ON feishu_bot_inputs(owner,assistant_id,command_id) WHERE command_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS feishu_bot_resources(resource_key TEXT PRIMARY KEY,owner TEXT NOT NULL,file_id TEXT NOT NULL);`);
    if (!engine.store.all<{name:string}>('PRAGMA table_info(feishu_bot_inputs)').some(column => column.name === 'attempts')) {
      engine.store.db.exec('ALTER TABLE feishu_bot_inputs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    }
  }
  private get store() { return this.engine.store; }
  projectMessages(owner: string, messages: UserMessage[]): UserMessage[] {
    const ids = messages.filter(message => message.role === 'user').map(message => message.id);
    if (!ids.length) return messages;
    const inputs = this.store.all<Pick<BotInput, 'id' | 'chat_id' | 'message_id' | 'payload' | 'converted'>>(
      `SELECT id,chat_id,message_id,payload,converted FROM feishu_bot_inputs WHERE owner=? AND id IN (${ids.map(() => '?').join(',')})`, owner, ...ids,
    );
    const sources = new Map(inputs.map(input => {
      const payload = JSON.parse(input.payload) as { sender_id: string; sender_name?: string; chat_name?: string };
      const metadata = input.converted ? (JSON.parse(input.converted) as Awaited<ReturnType<typeof convertBotInput>>).metadata : undefined;
      return [input.id, {
        chatId: input.chat_id, chatName: metadata?.chatName || payload.chat_name || input.chat_id,
        senderId: payload.sender_id, senderName: metadata?.senderName || payload.sender_name || payload.sender_id,
        messageId: input.message_id,
      }] as const;
    }));
    return messages.map(message => sources.has(message.id) ? { ...message, feishuSource: sources.get(message.id)! } : message);
  }
  assistant(owner: string, assistantId: string) {
    const conversation = this.store.conversation(assistantId);
    if (!conversation || conversation.owner !== owner || conversation.role !== 'assistant') throw new FeishuBotError('NOT_FOUND', '找不到此助理');
    if (this.engine.isResetting(owner)) throw new FeishuBotError('CONFLICT', '正在重置助手，请稍候');
    return conversation;
  }
  binding(owner: string, assistantId: string) {
    return this.store.get<BotBinding>("SELECT * FROM feishu_bot_bindings WHERE owner=? AND assistant_id=? ORDER BY rowid DESC LIMIT 1", owner, assistantId);
  }
  private exclusive<T>(assistantId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(assistantId) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(action).catch(error => {
      this.store.run("UPDATE feishu_bot_bindings SET error=? WHERE assistant_id=? AND status<>'disconnected'", this.engine.safeError(error), assistantId);
      throw error;
    });
    this.operations.set(assistantId, work);
    void work.finally(() => { if (this.operations.get(assistantId) === work) this.operations.delete(assistantId); }).catch(() => {});
    return work;
  }
  private view(binding: BotBinding | undefined, authorization: FeishuBotConnection | null) {
    return { authorization, binding: binding ? {
      assistantId: binding.assistant_id, connection_id: binding.connection_id,
      ...(binding.app_id ? { app_id: binding.app_id } : {}), status: binding.status,
      error: binding.error
        ?? this.store.get<{error:string}>("SELECT error FROM feishu_bot_inputs WHERE binding_id=? AND status IN ('pending','failed_unverified','rejected') AND error IS NOT NULL ORDER BY rowid DESC LIMIT 1", binding.id)?.error
        ?? this.store.get<{error:string}>("SELECT o.error FROM feishu_bot_outputs o JOIN feishu_bot_inputs i ON i.id=o.input_id WHERE i.binding_id=? AND o.status<>'sent' AND o.error IS NOT NULL ORDER BY o.rowid LIMIT 1", binding.id)?.error
        ?? null,
      pendingInputs: this.store.get<{count:number}>("SELECT count(*) AS count FROM feishu_bot_inputs WHERE binding_id=? AND status='pending'", binding.id)!.count,
      pendingOutputs: this.store.get<{count:number}>("SELECT count(*) AS count FROM feishu_bot_outputs o JOIN feishu_bot_inputs i ON i.id=o.input_id WHERE i.binding_id=? AND o.status<>'sent'", binding.id)!.count,
    } : null };
  }
  private validate(binding: BotBinding, authorization: FeishuBotConnection) {
    if (authorization.connection_id !== binding.connection_id || authorization.provider !== 'feishu' || authorization.purpose !== 'bot'
      || authorization.reference_scope.connection_id !== binding.connection_id
      || authorization.app_id && authorization.reference_scope.app_id !== authorization.app_id
      || binding.app_id && authorization.app_id !== binding.app_id) throw new FeishuBotError('CONFLICT', '机器人连接身份已变化，请重新核对');
    if (authorization.app_id) this.store.run('UPDATE feishu_bot_bindings SET app_id=? WHERE id=? AND app_id IS NULL', authorization.app_id, binding.id);
  }
  async read(owner: string, assistantId: string) {
    this.assistant(owner, assistantId);
    const binding = this.binding(owner, assistantId);
    if (!binding?.connection_id || binding.status === 'disconnected') return this.view(binding, null);
    const authorization = await this.engine.blade.client(owner).feishuBots.get(binding.connection_id);
    this.validate(binding, authorization);
    return this.view(this.binding(owner, assistantId), authorization);
  }
  create(owner: string, assistantId: string, requestId: string, timeZone = 'UTC') {
    return this.exclusive(assistantId, async () => {
      this.assistant(owner, assistantId);
      const reused = this.store.get<BotBinding>('SELECT * FROM feishu_bot_bindings WHERE owner=? AND create_request_id=?', owner, requestId);
      if (reused && (reused.assistant_id !== assistantId || reused.status === 'disconnected')) throw new FeishuBotError('CONFLICT', '此创建请求已用于另一连接，请重新连接');
      let binding = this.binding(owner, assistantId);
      if (!binding || binding.status === 'disconnected') {
        const token = randomBytes(32).toString('base64url');
        this.store.run("INSERT INTO feishu_bot_bindings(id,owner,assistant_id,create_request_id,status,token_hash,token_secret,time_zone) VALUES(?,?,?,?,'connecting',?,?,?)",
          randomUUID(), owner, assistantId, requestId, hash(token), this.store.encrypt(token), timeZone);
        binding = this.binding(owner, assistantId)!;
      }
      if (!binding.connection_id) {
        const authorization = await this.engine.blade.client(owner).feishuBots.create(binding.create_request_id);
        this.assistant(owner, assistantId);
        this.store.run('UPDATE feishu_bot_bindings SET connection_id=? WHERE id=?', authorization.connection_id, binding.id);
        binding = this.binding(owner, assistantId)!;
        this.validate(binding, authorization);
        return this.view(this.binding(owner, assistantId), authorization);
      }
      return this.read(owner, assistantId);
    });
  }
  authorize(owner: string, assistantId: string, action: FeishuBotAuthorizationAction, options: ConnectorAuthorizationOptions = {}) {
    return this.exclusive(assistantId, async () => {
      this.assistant(owner, assistantId);
      let binding = this.binding(owner, assistantId);
      if (!binding?.connection_id || binding.status === 'disconnected') throw new FeishuBotError('CONFLICT', '请先创建机器人连接');
      if (options.expected_connection_id && options.expected_connection_id !== binding.connection_id) throw new FeishuBotError('CONFLICT', '机器人连接已变化');
      const authorization = await this.engine.blade.client(owner).feishuBots.authorize(binding.connection_id, action,
        { ...(options.attempt_id ? { attempt_id: options.attempt_id } : {}),
          ...(action === 'permissions' ? { capabilities: [...BOT_CAPABILITIES, ...(options.capabilities?.includes('bot_read_group_history') ? ['bot_read_group_history'] : [])] } : {}) });
      this.assistant(owner, assistantId);
      this.validate(binding, authorization);
      if (action === 'cancel') {
        this.store.run("UPDATE feishu_bot_bindings SET status='connecting' WHERE id=? AND bound=0", binding.id);
        return authorization;
      }
      if (!authorization.error && ['ready', 'connected'].includes(authorization.phase)) this.releaseAuthorization(binding);
      if (['ready', 'connected'].includes(authorization.phase) && this.binding(owner, assistantId)?.status !== 'paused') {
        const token = this.store.decrypt(binding.token_secret);
        const bound = await this.engine.blade.client(owner).feishuBots.bind(binding.connection_id,
          `${this.engine.config.publicUrl}/api/push/feishu-bot/${token}`);
        this.validate(binding, bound);
        if (!bound.delivery_bound || bound.subscription_state !== 'enabled') throw new FeishuBotError('CONFLICT', '机器人推送尚未绑定完成');
        this.assistant(owner, assistantId);
        if (this.binding(owner, assistantId)?.status === 'paused') return bound;
        this.store.run("UPDATE feishu_bot_bindings SET status='active',bound=1,error=NULL WHERE id=?", binding.id);
        this.store.event(owner); this.engine.wake();
        return bound;
      }
      binding = this.binding(owner, assistantId)!;
      this.store.event(owner);
      return authorization;
    });
  }
  lifecycle(owner: string, assistantId: string, action: 'pause' | 'resume' | 'disconnect') {
    return this.exclusive(assistantId, async () => {
      this.assistant(owner, assistantId);
      const binding = this.binding(owner, assistantId);
      if (!binding?.connection_id || binding.status === 'disconnected') return this.view(binding, null);
      if (action !== 'resume') this.store.run("UPDATE feishu_bot_bindings SET status='paused',pending_action=? WHERE id=?", action, binding.id);
      if (action === 'disconnect') {
        await this.disconnect(binding);
        this.store.run("UPDATE feishu_bot_bindings SET status='disconnected',bound=0,error=NULL,pending_action=NULL WHERE id=?", binding.id);
        this.store.event(owner);
        return this.view(this.binding(owner, assistantId), null);
      }
      if (action === 'resume' && !binding.bound) throw new FeishuBotError('CONFLICT', '请先完成机器人连接');
      const authorization = await this.engine.blade.client(owner).feishuBots[action](binding.connection_id);
      this.validate(binding, authorization);
      this.assistant(owner, assistantId);
      if (action === 'resume' && (!authorization.delivery_bound || authorization.subscription_state !== 'enabled')) throw new FeishuBotError('CONFLICT', '机器人推送尚未恢复');
      this.store.run('UPDATE feishu_bot_bindings SET status=?,error=NULL,pending_action=NULL WHERE id=?', action === 'pause' ? 'paused' : 'active', binding.id);
      this.store.event(owner); this.engine.wake();
      return this.view(this.binding(owner, assistantId), authorization);
    });
  }
  private async disconnect(binding: BotBinding) {
    try {
      await this.engine.blade.client(binding.owner).feishuBots.disconnect(binding.connection_id!);
    } catch (error) {
      if (!(error instanceof BladeApiError) || error.status !== 404) throw error;
      const body = await error.response.clone().json().catch(() => null) as {code?:string;detail?:string;reference_scope?:{connection_id?:string;app_id?:string}} | null;
      const scoped = body?.code === 'NOT_FOUND' && body.reference_scope?.connection_id === binding.connection_id && body.reference_scope?.app_id === binding.app_id;
      const missing = !body?.code && body?.detail === 'SW 中的连接已不存在，请重新连接';
      if (!scoped && !missing) throw error;
    }
  }
  stop(owner: string, assistantId?: string) {
    this.store.run("UPDATE feishu_bot_bindings SET status='paused',pending_action=CASE WHEN connection_id IS NOT NULL THEN 'pause' ELSE NULL END WHERE owner=? AND status<>'disconnected'" + (assistantId ? ' AND assistant_id=?' : ''), owner, ...(assistantId ? [assistantId] : []));
  }
  async receive(token: string, payload: unknown) {
    const binding = this.byToken(token);
    if (!binding) throw new FeishuBotError('NOT_FOUND', '推送地址无效');
    const incoming = z.union([cardActionEvent, botEvent]);
    const events = z.union([incoming, z.object({ events: z.array(incoming).min(1).max(50) })]).parse(payload);
    const items = 'events' in events && Array.isArray(events.events) ? events.events : [events as z.infer<typeof incoming>];
    for (const event of items) {
      if (event.type === 'card.action.trigger') {
        const action = event as CardActionEvent;
        if (action.message_id !== `card-action:${action.action.event_id}`) throw new FeishuBotError('BAD_REQUEST', '点击事件身份不匹配');
        const original = this.store.get<{payload:string;source_payload:string}>(`SELECT o.payload,i.payload AS source_payload FROM feishu_bot_outputs o JOIN feishu_bot_inputs i ON i.id=o.input_id
          WHERE o.owner=? AND i.connection_id=? AND i.chat_id=? AND o.remote_message_id=? AND o.publication_id=?`, binding.owner, action.connection_id, action.chat_id, action.reply_to_message_id, action.action.question_id);
        if (!original) throw new FeishuBotError('BAD_REQUEST', '找不到原提问消息');
        try { selectedCardAnswer(action, JSON.parse(original.payload).question); }
        catch { throw new FeishuBotError('BAD_REQUEST', '点击与原提问不匹配'); }
        event.chat_type = JSON.parse(original.source_payload).chat_type;
      }
      if (event.connection_id !== binding.connection_id || event.app_id !== binding.app_id
        || event.reference_scope.connection_id !== binding.connection_id || event.reference_scope.app_id !== binding.app_id
        || event.type !== 'card.action.trigger' && ((event as z.infer<typeof botEvent>).raw.message_id !== event.message_id || (event as z.infer<typeof botEvent>).raw.chat_id !== event.chat_id
        || event.chat_type === 'group' && !event.mentions_bot)) throw new FeishuBotError('BAD_REQUEST', '消息不属于此机器人或不是对机器人的输入');
      const envelope = event.raw_event as { event?: { message?: { message_id?: string; chat_id?: string }; sender?: { sender_type?: string; sender_id?: { open_id?: string } } } } | undefined;
      if (envelope?.event && (envelope.event.message?.message_id !== event.message_id || envelope.event.message?.chat_id !== event.chat_id
        || envelope.event.sender?.sender_type !== 'user' || envelope.event.sender.sender_id?.open_id !== event.sender_id)) throw new FeishuBotError('BAD_REQUEST', '原始消息来源不匹配');
    }
    const fresh = items.filter(event => !this.store.get('SELECT id FROM feishu_bot_inputs WHERE connection_id=? AND message_id=?', event.connection_id, event.message_id));
    if (!fresh.length) return { stored: 0, duplicates: items.length, skipped: 0 };
    this.assistant(binding.owner, binding.assistant_id);
    if (binding.status !== 'active') throw new FeishuBotError('CONFLICT', '机器人已暂停或断开');
    const authorization = await this.engine.blade.client(binding.owner).feishuBots.get(binding.connection_id!);
    this.validate(binding, authorization);
    if (!authorization.delivery_bound || authorization.subscription_state !== 'enabled') throw new FeishuBotError('CONFLICT', '机器人推送尚未启用');
    let stored = 0;
    this.store.transaction(() => {
      this.assistant(binding.owner, binding.assistant_id);
      if (this.binding(binding.owner, binding.assistant_id)?.id !== binding.id || this.binding(binding.owner, binding.assistant_id)?.status !== 'active') throw new FeishuBotError('CONFLICT', '机器人连接已变化');
      for (const event of items) {
        stored += Number(this.store.run('INSERT OR IGNORE INTO feishu_bot_inputs(id,owner,binding_id,assistant_id,connection_id,app_id,chat_id,message_id,payload,received_at,time_zone) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          randomUUID(), binding.owner, binding.id, binding.assistant_id, event.connection_id, event.app_id, event.chat_id, event.message_id, JSON.stringify(event), new Date().toISOString(), binding.time_zone).changes);
      }
    });
    this.engine.wake();
    return { stored, duplicates: items.length - stored, skipped: 0 };
  }
  private active(input: BotInput) {
    const binding = this.store.get<BotBinding>('SELECT * FROM feishu_bot_bindings WHERE id=? AND owner=?', input.binding_id, input.owner);
    const conversation = this.store.conversation(input.assistant_id);
    return binding?.status === 'active' && binding.connection_id === input.connection_id && binding.app_id === input.app_id && !conversation?.archived && binding.assistant_id === input.assistant_id && conversation?.owner === input.owner && conversation.role === 'assistant' && !this.engine.isResetting(input.owner);
  }
  tick(): Promise<void> {
    if (this.processing) return this.processing;
    this.processing = Promise.resolve().then(() => this.process()).finally(() => { this.processing = undefined; });
    return this.processing;
  }
  private async process() {
    const results = await Promise.allSettled([this.processInputs(), this.processOutputs(), this.processBindings()]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  private async processBindings() {
    for (const binding of this.store.all<BotBinding>('SELECT * FROM feishu_bot_bindings WHERE pending_action IS NOT NULL AND next_attempt<=?', Date.now())) {
      if (!binding.connection_id || this.operations.has(binding.assistant_id)) continue;
      try {
        await this.exclusive(binding.assistant_id, async () => {
          if (binding.pending_action === 'disconnect') {
            await this.disconnect(binding);
            this.store.run("UPDATE feishu_bot_bindings SET status='disconnected',bound=0,pending_action=NULL,error=NULL WHERE id=?", binding.id);
          } else {
            const view = await this.engine.blade.client(binding.owner).feishuBots.pause(binding.connection_id!);
            this.validate(binding, view);
            this.store.run('UPDATE feishu_bot_bindings SET pending_action=NULL,error=NULL WHERE id=?', binding.id);
          }
          this.store.event(binding.owner);
        });
      } catch (error) { this.store.run('UPDATE feishu_bot_bindings SET error=?,next_attempt=? WHERE id=?', this.engine.safeError(error), Date.now() + 5000, binding.id); }
    }
  }
  private async processInputs() {
    const inputs = this.store.all<PendingBotInput>(`WITH due AS (
      SELECT i.*, i.rowid AS arrival, existing.id AS existing_command, q.message_id AS question_id,
        o.payload AS question_payload, json_extract(source.payload,'$.sender_id') AS source_sender,
        json_extract(origin.payload,'$.ownerInput') AS source_owner_input,
        CASE WHEN existing.id IS NOT NULL OR q.status <> 'waiting'
          OR (q.message_id IS NOT NULL AND json_extract(origin.payload,'$.ownerInput')=0
            AND json_extract(source.payload,'$.sender_id')=json_extract(i.payload,'$.sender_id'))
          OR (o.id IS NULL AND (json_extract(i.payload,'$.type')='card.action.trigger' OR json_extract(i.payload,'$.chat_type')='group'))
          THEN 0 ELSE 1 END AS needs_identity
      FROM feishu_bot_inputs i
      JOIN feishu_bot_bindings b ON b.id=i.binding_id AND b.owner=i.owner AND b.assistant_id=i.assistant_id
      JOIN conversations c ON c.id=i.assistant_id AND c.owner=i.owner
      LEFT JOIN commands existing ON existing.id=(SELECT id FROM commands WHERE owner=i.owner AND conversation_id=i.assistant_id
        AND kind IN ('user','answer') AND json_extract(payload,'$.messageId')=i.id LIMIT 1)
      LEFT JOIN feishu_bot_outputs o ON o.id=(SELECT output.id FROM feishu_bot_outputs output
        JOIN feishu_bot_inputs original ON original.id=output.input_id
        JOIN ask_user_questions question ON question.message_id=output.publication_id AND question.conversation_id=i.assistant_id
        WHERE original.owner=i.owner AND original.connection_id=i.connection_id AND original.app_id=i.app_id
          AND original.chat_id=i.chat_id AND output.remote_message_id=coalesce(json_extract(i.payload,'$.reply_to_message_id'),json_extract(i.payload,'$.raw.parent_id'))
          AND (json_extract(i.payload,'$.type') IS NOT 'card.action.trigger' OR question.message_id=json_extract(i.payload,'$.action.question_id'))
        ORDER BY output.rowid LIMIT 1)
      LEFT JOIN ask_user_questions q ON q.message_id=o.publication_id
      LEFT JOIN feishu_bot_inputs source ON source.id=o.input_id
      LEFT JOIN commands origin ON origin.id=source.command_id AND origin.owner=i.owner
      WHERE i.status='pending' AND i.next_attempt<=? AND b.status='active' AND c.role='assistant' AND c.archived=0
    ), ranked AS (
      SELECT due.*, row_number() OVER (PARTITION BY needs_identity,owner ORDER BY arrival) AS turn FROM due
    ), batch AS (
      SELECT ranked.*, row_number() OVER (PARTITION BY needs_identity ORDER BY turn,arrival) AS position FROM ranked
    )
    SELECT * FROM batch WHERE position<=20 ORDER BY needs_identity,position`, Date.now());
    const owners = new Map<string, PendingBotInput[]>();
    for (const input of inputs) {
      if (input.existing_command && this.active(input)) this.markQueued(input.id, input.existing_command);
      if (input.needs_identity) {
        const rows = owners.get(input.owner) ?? [];
        rows.push(input);
        owners.set(input.owner, rows);
      }
    }
    const batches = owners.values();
    await Promise.all([
      (async () => { for (const input of inputs) if (!input.needs_identity && !input.existing_command) await this.processInput(input); })(),
      ...Array.from({ length: Math.min(4, owners.size) }, async () => {
        for (const rows of batches) {
          let office: ReturnType<typeof currentFeishuOffice> | undefined;
          const bots = new Map<string, Promise<FeishuBotConnection | undefined>>();
          for (const input of rows) await this.processInput(input, async event => {
            let view = bots.get(input.connection_id);
            if (!view) {
              view = readAuthorization(signal => this.engine.blade.client(input.owner).feishuBots.get(input.connection_id, { signal }));
              bots.set(input.connection_id, view);
            }
            const bot = await view;
            if (bot?.owner_open_id) return feishuBotOwner(bot, event);
            office ??= currentFeishuOffice(this.engine, input.owner);
            return feishuBotOwner(bot, event, await office);
          });
        }
      }),
    ]);
  }
  private rejectInput(input: BotInput, message: string) {
    this.store.run("UPDATE feishu_bot_inputs SET status='rejected',error=?,next_attempt=0 WHERE id=? AND status='pending'", message, input.id);
    this.store.event(input.owner, 'feishu-bot');
  }
  private async processInput(input: PendingBotInput, identify?: (event: {connection_id:string;app_id:string;sender_id:string}) => Promise<boolean | 'unverified'>) {
    if (!this.active(input)) return;
    try {
      const event = JSON.parse(input.payload);
      const questionWaiting = () => !input.question_id || this.store.question(input.owner, input.question_id)?.status === 'waiting';
      if (!questionWaiting() || (event.type === 'card.action.trigger' && !input.question_id)) {
        this.rejectInput(input, '原提问不存在或已回答');
        return;
      }
      const identity = identify ? await identify(event) : false;
      if (!this.active(input)) return;
      if (!questionWaiting()) {
        this.rejectInput(input, '原提问已回答');
        return;
      }
      if (identity === 'unverified') {
        const attempts = (input.attempts ?? 0) + 1;
        const failed = attempts > identityRetryMs.length;
        this.store.run("UPDATE feishu_bot_inputs SET attempts=?,status=?,error=?,next_attempt=? WHERE id=? AND status='pending'",
          attempts, failed ? 'failed_unverified' : 'pending',
          failed ? '多次核验飞书发送者身份失败，这条消息未交给助理。请重新发送。' : identityError,
          failed ? 0 : Date.now() + identityRetryMs[attempts - 1], input.id);
        if (failed) this.store.event(input.owner, 'feishu-bot');
        return;
      }
      if (input.question_id && !identity && (input.source_sender !== event.sender_id || input.source_owner_input !== 0)) {
        this.rejectInput(input, '只有原提问的授权收件人可以回答');
        return;
      }
      const converted = event.type === 'card.action.trigger' ? { content: String(event.content), attachments: [], metadata: {} }
        : input.converted ? JSON.parse(input.converted) as Awaited<ReturnType<typeof convertBotInput>> : await convertBotInput(this.engine, input);
      if (!this.active(input)) return;
      this.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE id=?', JSON.stringify(converted), input.id);
      const context = feishuSourceContext(input, converted);
      const frozenTime = freezeInputTime(input.time_zone, input.received_at);
      if (input.question_id) {
        if (!questionWaiting()) {
          this.rejectInput(input, '原提问已回答');
          return;
        }
        const answer = event.type === 'card.action.trigger' ? selectedCardAnswer(event as CardActionEvent, JSON.parse(input.question_payload!).question)
          : { selections: {}, custom: { 0: converted.content } };
        const result = await this.engine.questions.queueAnswer(input.owner, input.question_id, answer,
          { ownerInput: identity, requestId: input.id, content: converted.content, attachments: converted.attachments, context, receivedAt: frozenTime.receivedAt, timeZone: frozenTime.timeZone });
        if (result.messageId !== input.id) {
          this.rejectInput(input, '原提问已回答');
          return;
        }
        const command = this.store.get<{id:string}>("SELECT id FROM commands WHERE owner=? AND conversation_id=? AND kind='answer' AND json_extract(payload,'$.messageId')=?", input.owner, input.assistant_id, input.id);
        if (!command) throw new Error('原生问题回答尚未持久保存');
        this.markQueued(input.id, command.id);
      } else {
        this.store.transaction(() => {
          const conversation = this.assistant(input.owner, input.assistant_id);
          const commandId = queueUserInput(this.store, conversation, { ownerInput: identity && event.chat_type === 'p2p', messageId: input.id, content: converted.content, attachments: converted.attachments, receivedAt: frozenTime.receivedAt, timeZone: frozenTime.timeZone, contextAttachments: [context] });
          this.store.run("UPDATE feishu_bot_inputs SET command_id=?,status='queued',error=NULL WHERE id=?", commandId, input.id);
        });
        this.engine.wake();
      }
    } catch (error) {
      const submitted = input.question_id && this.store.get(
        "SELECT id FROM commands WHERE owner=? AND conversation_id=? AND kind='answer' AND json_extract(payload,'$.messageId')=?",
        input.owner, input.assistant_id, input.id);
      if (input.question_id && !submitted && this.store.question(input.owner, input.question_id)?.status !== 'waiting') this.rejectInput(input, '原提问已回答');
      else this.fail('feishu_bot_inputs', input.id, error);
    }
  }
  private markQueued(id: string, commandId: string) {
    this.store.run("UPDATE feishu_bot_inputs SET command_id=?,status='queued',error=NULL WHERE id=?", commandId, id);
    this.engine.wake();
  }
  private async processOutputs() {
    await this.queuePublications();
    for (const output of this.store.all<BotOutput>(`SELECT o.* FROM feishu_bot_outputs o
      JOIN feishu_bot_inputs i ON i.id=o.input_id AND i.owner=o.owner
      JOIN feishu_bot_bindings b ON b.id=i.binding_id AND b.owner=i.owner AND b.assistant_id=i.assistant_id
      JOIN conversations c ON c.id=i.assistant_id AND c.owner=i.owner
      WHERE o.status IN ('pending','unknown') AND o.next_attempt<=? AND b.status='active' AND c.role='assistant' AND c.archived=0
      AND NOT EXISTS(SELECT 1 FROM feishu_bot_outputs earlier WHERE earlier.input_id=o.input_id AND earlier.rowid<o.rowid AND earlier.status<>'sent')
      ORDER BY o.rowid LIMIT 50`, Date.now())) {
      const input = this.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE id=?', output.input_id);
      if (!input || !this.active(input)) continue;
      if (this.store.get("SELECT id FROM feishu_bot_outputs WHERE input_id=? AND rowid<(SELECT rowid FROM feishu_bot_outputs WHERE id=?) AND status<>'sent'", input.id, output.id)) continue;
      try { await this.deliver(input, output); }
      catch (error) { this.fail('feishu_bot_outputs', output.id, error); }
    }
  }
  private fail(table: 'feishu_bot_inputs' | 'feishu_bot_outputs', rowId: string, error: unknown) {
    this.store.run(`UPDATE ${table} SET error=?,next_attempt=? WHERE id=?`, this.engine.safeError(error), Date.now() + 5000, rowId);
  }
  input(owner: string, assistantId: string, commandId: string | undefined) {
    const command = this.store.ledger.inputCommand(owner, assistantId, commandId);
    return command ? this.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE command_id=? AND owner=? AND assistant_id=?', command.id, owner, assistantId) : undefined;
  }
  private async queuePublications() {
    for (const row of this.store.all<{message_id:string;conversation_id:string;owner:string;tool_call_id:string}>(`SELECT q.message_id,q.conversation_id,c.owner,q.tool_call_id
      FROM ask_user_questions q JOIN conversations c ON c.id=q.conversation_id
      WHERE c.role='assistant' AND c.archived=0 AND q.status='waiting'
      AND EXISTS(SELECT 1 FROM feishu_bot_inputs i WHERE i.assistant_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM activity_publications p WHERE p.message_id=q.message_id) LIMIT 50`)) {
      try {
        const source = await this.engine.questions.publicationSource(row.owner, this.assistant(row.owner, row.conversation_id), row.tool_call_id);
        this.store.ledger.source.run(source, () => this.store.ledger.publish(row.owner, row.message_id));
      } catch (error) { this.store.run('UPDATE feishu_bot_bindings SET error=? WHERE assistant_id=? AND status<>?', this.engine.safeError(error), row.conversation_id, 'disconnected'); }
    }
    if (!this.store.get('SELECT 1 FROM feishu_bot_inputs WHERE command_id IS NOT NULL LIMIT 1')) return;
    for (const row of this.store.all<{input_id:string;message_id:string;owner:string;content:string;attachments:string;definition:string|null}>(`SELECT i.id AS input_id,p.message_id,i.owner,m.content,m.attachments,q.definition FROM feishu_bot_inputs i
      CROSS JOIN commands c ON c.conversation_id=i.assistant_id AND c.owner=i.owner AND i.command_id=CASE WHEN c.kind='instruction' THEN COALESCE(json_extract(c.payload,'$.modelRecoveryFrom'),c.id) ELSE c.id END
      CROSS JOIN activity_publications p ON p.command_id=c.id AND p.owner=i.owner
      JOIN messages m ON m.id=p.message_id
      LEFT JOIN ask_user_questions q ON q.message_id=m.id
      WHERE i.command_id IS NOT NULL AND m.role='assistant' AND NOT EXISTS(SELECT 1 FROM feishu_bot_outputs o WHERE o.publication_id=p.message_id) ORDER BY m.sequence LIMIT 100`)) {
      this.store.transaction(() => {
        const rendered = questionMessage(row.message_id, row.content, row.definition);
        const parts = [...textParts(rendered.text).map((part,i)=>({...part, ...(i===0 ? {question:rendered.question,card_callback_enabled:false} : {})})), ...(JSON.parse(row.attachments) as Attachment[]).map(file => ({ fileId: file.id }))];
        for (const [part, payload] of parts.entries()) this.store.run('INSERT OR IGNORE INTO feishu_bot_outputs(id,owner,input_id,publication_id,part,payload) VALUES(?,?,?,?,?,?)', randomUUID(), row.owner, row.input_id, row.message_id, part, JSON.stringify(payload));
      });
    }
  }
  private async deliver(input: BotInput, output: BotOutput) {
    const event = JSON.parse(input.payload);
    if (event.type === 'card.action.trigger') input = { ...input, message_id: event.reply_to_message_id };
    const sdk = this.engine.blade.client(input.owner).feishuBots;
    const scope = { connection_id: input.connection_id, app_id: input.app_id };
    let receipt: FeishuBotOperationResult<FeishuBotReceipt>;
    if (output.status === 'unknown') {
      const payload = JSON.parse(output.payload) as {fileId?:string};
      receipt = await sdk.getReceipt(input.connection_id, { reference_scope: scope,
        ...(output.operation_id ? { operation_id: output.operation_id } : payload.fileId ? { request_id: output.id } : { idempotency_key: output.id }) });
      if (!receipt.ok && receipt.error?.code === 'NOT_FOUND') {
        this.checkScope(receipt, scope);
        this.store.run("UPDATE feishu_bot_outputs SET status='pending',operation_id=NULL WHERE id=?", output.id);
        return;
      }
    } else {
      const payload = JSON.parse(output.payload) as { text?: string; fileId?: string; question?: import('@blade-hq/agent-client').FeishuMessageQuestion; card_callback_enabled?: boolean };
      if (payload.fileId) return this.deliverFile(input, output, payload.fileId);
      this.store.run("UPDATE feishu_bot_outputs SET status='unknown' WHERE id=?", output.id);
      receipt = await sdk.replyMessage(input.connection_id, { reference_scope: scope, message_id: input.message_id, text: payload.text!, question: payload.question, card_callback_enabled: false, idempotency_key: output.id });
    }
    this.receipt(output, receipt, scope);
  }
  private checkScope(response: FeishuBotOperationResult<unknown>, scope: {connection_id:string;app_id:string}) {
    if (response.reference_scope.connection_id !== scope.connection_id || response.reference_scope.app_id !== scope.app_id) throw new Error('发送回执不属于原机器人');
  }
  private receipt(output: BotOutput, response: FeishuBotOperationResult<FeishuBotReceipt>, scope: {connection_id:string;app_id:string}) {
    this.checkScope(response, scope);
    const receipt = response.data;
    if (receipt?.operation_id) this.store.run('UPDATE feishu_bot_outputs SET operation_id=? WHERE id=?', receipt.operation_id, output.id);
    if (this.blockAuthorization(output, response, 'send')) throw new Error(receipt?.error?.message ?? response.error?.message ?? '请补充机器人发送权限');
    if (receipt?.status === 'succeeded' && response.ok && response.outcome === 'success') {
      const result = receipt.result as {code?:number;data?:{message_id?:string}} | undefined;
      this.store.run("UPDATE feishu_bot_outputs SET status='sent',remote_message_id=?,error=NULL WHERE id=?", receipt.message_id ?? result?.data?.message_id ?? null, output.id);
    } else if (receipt?.status === 'retryable_rejected') {
      this.store.run("UPDATE feishu_bot_outputs SET status='pending',operation_id=NULL WHERE id=?", output.id);
      throw new Error(receipt.error?.message ?? response.error?.message ?? '飞书暂未接受发送，稍后按原请求重试');
    } else {
      this.store.run('UPDATE feishu_bot_outputs SET status=? WHERE id=?', receipt?.status === 'rejected' ? 'failed' : 'unknown', output.id);
      throw new Error(receipt?.error?.message ?? response.error?.message ?? '飞书发送结果待核对');
    }
  }
  private blockAuthorization(output: BotOutput, response: FeishuBotOperationResult<FeishuBotReceipt<unknown>>, stage: 'send' | 'upload') {
    const error = response.data?.error ?? response.error;
    if (!(response.data?.status === 'rejected' || response.data?.status === 'retryable_rejected' || !response.ok && response.outcome === 'failed')
      || !(error?.code?.startsWith('APP_PERMISSION_') || error?.code === 'USER_AUTH_REQUIRED')) return false;
    const current = this.store.get<BotOutput>('SELECT * FROM feishu_bot_outputs WHERE id=?', output.id)!;
    this.store.run("UPDATE feishu_bot_outputs SET status='failed',payload=?,error=? WHERE id=?", JSON.stringify({ ...JSON.parse(current.payload), authorizationBlocked: stage }), error.message, output.id);
    return true;
  }
  private releaseAuthorization(binding: BotBinding) {
    this.store.transaction(() => {
      for (const output of this.store.all<BotOutput>(`SELECT o.* FROM feishu_bot_outputs o JOIN feishu_bot_inputs i ON i.id=o.input_id
        WHERE i.binding_id=? AND o.status='failed' AND json_extract(o.payload,'$.authorizationBlocked') IN ('send','upload')`, binding.id)) {
        const payload = JSON.parse(output.payload);
        if (payload.authorizationBlocked === 'upload') { payload.uploadUnknown = false; delete payload.uploadOperationId; }
        delete payload.authorizationBlocked;
        this.store.run("UPDATE feishu_bot_outputs SET status='pending',operation_id=NULL,next_attempt=0,error=NULL,payload=? WHERE id=?", JSON.stringify(payload), output.id);
      }
    });
  }
  private async deliverFile(input: BotInput, output: BotOutput, fileId: string): Promise<void> {
    const sdk = this.engine.blade.client(input.owner).feishuBots;
    const scope = { connection_id: input.connection_id, app_id: input.app_id };
    const payload = JSON.parse(output.payload) as {fileId:string;artifactId?:string;fileKey?:string;uploadOperationId?:string;uploadUnknown?:boolean};
    const file = this.store.file(input.owner, fileId);
    if (!file) throw new Error('原请求的持久附件不存在');
    if (!payload.artifactId) {
      const stream = this.store.fileStream(fileId);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const artifact = await sdk.uploadArtifact(input.connection_id, new Blob([Buffer.concat(chunks)], { type: file.mime }), file.name, `${output.id}:artifact`);
      if (artifact.reference_scope.connection_id !== scope.connection_id || artifact.reference_scope.app_id !== scope.app_id) throw new Error('文件上传回执不属于原机器人');
      payload.artifactId = artifact.artifact_id;
      this.store.run('UPDATE feishu_bot_outputs SET payload=? WHERE id=?', JSON.stringify(payload), output.id);
    }
    if (!payload.fileKey) {
      const recovering = payload.uploadUnknown === true;
      payload.uploadUnknown = true;
      this.store.run('UPDATE feishu_bot_outputs SET payload=? WHERE id=?', JSON.stringify(payload), output.id);
      const response = recovering
        ? await sdk.getReceipt(input.connection_id, { reference_scope: scope, ...(payload.uploadOperationId ? { operation_id: payload.uploadOperationId } : { request_id: `${output.id}:upload` }) })
        : await sdk.uploadFile(input.connection_id, { reference_scope: scope, request_id: `${output.id}:upload`, data: { artifact_id: payload.artifactId!, file_type: 'stream' } });
      this.checkScope(response, scope);
      if (this.blockAuthorization(output, response, 'upload')) throw new Error(response.data?.error?.message ?? response.error?.message ?? '请补充机器人文件权限');
      payload.uploadOperationId = response.data?.operation_id;
      const result = response.data?.result as unknown as { code?:number; data?:{file_key?:string} } | undefined;
      if (response.data?.status === 'retryable_rejected' || !response.ok && response.error?.code === 'NOT_FOUND') { payload.uploadUnknown = false; delete payload.uploadOperationId; }
      if (response.data?.status === 'rejected') this.store.run("UPDATE feishu_bot_outputs SET status='failed' WHERE id=?", output.id);
      if (response.data?.status === 'succeeded' && response.ok && response.outcome === 'success' && result?.code === 0) payload.fileKey = result.data?.file_key;
      this.store.run('UPDATE feishu_bot_outputs SET payload=? WHERE id=?', JSON.stringify(payload), output.id);
      if (!payload.fileKey) throw new Error('文件上传尚未确认');
    }
    if (!this.active(input)) return;
    this.store.run("UPDATE feishu_bot_outputs SET status='unknown' WHERE id=?", output.id);
    const response = await sdk.replyTypedMessage(input.connection_id, { reference_scope: scope, request_id: output.id,
      params: { message_id: input.message_id }, data: { msg_type: 'file', content: JSON.stringify({ file_key: payload.fileKey }) } });
    this.receipt(output, response, scope);
  }
  byToken(token: string) {
    if (!token || token.length > 200) return undefined;
    return this.store.get<BotBinding>('SELECT * FROM feishu_bot_bindings WHERE token_hash=?', hash(token));
  }
}
