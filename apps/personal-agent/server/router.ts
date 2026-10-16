import { initTRPC, TRPCError, tracked } from '@trpc/server';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Store, id } from './store.js';
import type { Engine } from './engine.js';
import { ScheduleError } from './schedules.js';
import { availableModels, REASONING_LEVELS } from './model-settings.js';

export interface Context { owner?: string; engine: Engine }
const t = initTRPC.context<Context>().create({ sse: { ping: { enabled: true, intervalMs: 10000 }, client: { reconnectAfterInactivityMs: 25000 } } });
const authenticated = t.procedure.use(({ ctx, next }) => {
  if (!ctx.owner) throw new TRPCError({ code: 'UNAUTHORIZED', message: '请先登录' });
  return next({ ctx: { ...ctx, owner: ctx.owner } });
});
const administrator = authenticated.use(async ({ ctx, next }) => {
  if ((await ctx.engine.blade.client(ctx.owner).auth.getMe({ signal: AbortSignal.timeout(2000) })).is_admin !== true) throw new TRPCError({ code: 'FORBIDDEN', message: '只有管理员可以修改共享设置' });
  return next();
});
function scheduleResult<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof ScheduleError) throw new TRPCError({ code: error.code, message: error.message });
    throw error;
  }
}
export function createRouter(engine: Engine) {
  return t.router({
    email: t.router({
      identity: authenticated.query(async ({ ctx }) => ({ ...await engine.email.identity(ctx.owner), enabled: engine.email.configuration().enabled })),
      settings: administrator.query(() => engine.email.configuration()),
      configure: administrator.input(z.object({ enabled: z.boolean(), apiKey: z.string().trim().min(1).max(1024).optional() }).strict()).mutation(({ input }) => {
        try { return engine.email.configure(input.enabled, input.apiKey); }
        catch { throw new TRPCError({ code: 'BAD_REQUEST', message: '配置未保存，启用邮件发送前请填写服务密钥' }); }
      }),
    }),
    schedules: t.router({
      list: authenticated.query(({ctx}) => ctx.engine.schedules.list(ctx.owner)),
      get: authenticated.input(z.object({id:z.uuid()})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.get(ctx.owner,input.id))),
      update: authenticated.input(z.object({id:z.uuid(),action:z.enum(['stop','start','renew','delete'])})).mutation(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.update(ctx.owner,input.id,{action:input.action}))),
      runs: authenticated.input(z.object({id:z.uuid(),offset:z.number().int().min(0).default(0)})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.runs(ctx.owner,input.id,input.offset))),
      run: authenticated.input(z.object({id:z.uuid()})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.run(ctx.owner,input.id))),
    }),
    modelSettings: t.router({
      get: administrator.query(async ({ ctx }) => {
        const catalog = await engine.modelSettings.catalog(ctx.owner);
        return { settings: await engine.modelSettings.initialize(ctx.owner, catalog), models: availableModels(catalog) };
      }),
      save: administrator.input(z.object({ model: z.string().min(1).max(512), reasoningLevel: z.enum(REASONING_LEVELS).nullable() }).strict()).mutation(async ({ ctx, input }) => {
        try { return await engine.modelSettings.save(ctx.owner, input.model, input.reasoningLevel); }
        catch (error) { throw new TRPCError({ code: 'BAD_REQUEST', message: engine.safeError(error) }); }
      }),
    }),
    snapshot: authenticated.query(({ ctx }) => { engine.prepareMain(ctx.owner); return engine.snapshot(ctx.owner); }),
    retryConfiguration: authenticated.input(z.object({ conversationId: z.uuid() })).mutation(({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到对话' });
      engine.blade.retryConfiguration(conversation.id);
      engine.wake();
      return { ok: true };
    }),
    artifacts: authenticated.input(z.object({ limit: z.number().int().min(1).max(100).default(40), cursor: z.object({ createdAt: z.iso.datetime(), sequence: z.number().int().positive(), id: z.uuid() }).optional() })).query(({ ctx, input }) => engine.store.artifacts(ctx.owner, input.limit, input.cursor)),
    history: authenticated.input(z.object({ before: z.number().int().positive() })).query(({ ctx, input }) => engine.store.messages(ctx.owner, input.before)),
    reset: authenticated.input(z.object({ conversationId: z.uuid() })).mutation(async ({ ctx, input }) => {
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      if (engine.store.main(ctx.owner).id !== input.conversationId) throw new TRPCError({ code: 'CONFLICT', message: '助手已重置，请刷新页面' });
      await engine.reset(ctx.owner);
      return { ok: true };
    }),
    send: authenticated.input(z.object({ requestId: z.uuid(), content: z.string().max(64000), attachments: z.array(z.uuid()).max(10).default([]), replyTo: z.uuid().optional() })).mutation(({ ctx, input }) => {
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      const store = engine.store;
      const existing = store.message(ctx.owner, input.requestId);
      if (existing) {
        if (existing.role !== 'user' || existing.content !== input.content || existing.reply_to !== (input.replyTo ?? null) || JSON.stringify(JSON.parse(existing.attachments).map((f: { id: string }) => f.id)) !== JSON.stringify(input.attachments)) throw new TRPCError({ code: 'CONFLICT', message: '同一发送请求不能变更内容' });
        return { messageId: existing.id };
      }
      if (!input.content.trim() && !input.attachments.length) throw new TRPCError({ code: 'BAD_REQUEST', message: '请输入消息或选择附件' });
      if (input.replyTo && !store.message(ctx.owner, input.replyTo)) throw new TRPCError({ code: 'NOT_FOUND', message: '引用的消息不存在' });
      const attachments = input.attachments.map(fileId => { const file = store.file(ctx.owner, fileId); if (!file) throw new TRPCError({ code: 'NOT_FOUND', message: '附件不存在' }); return file; });
      const main = store.main(ctx.owner);
      store.transaction(() => {
        store.insertMessage(ctx.owner, 'user', input.content, attachments, { messageId: input.requestId, replyTo: input.replyTo });
        store.command(ctx.owner, main.id, 'user', { content: input.content, attachments: input.attachments, messageId: input.requestId, replyTo: input.replyTo });
        store.event(ctx.owner);
      });
      engine.wake(); return { messageId: input.requestId };
    }),
    debug: authenticated.input(z.object({ conversationId: z.uuid(), before: z.number().int().positive().optional() })).query(({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner) throw new TRPCError({ code: 'NOT_FOUND' });
      return engine.store.debugEntries(ctx.owner, conversation.id, input.before);
    }),
    workDetail: authenticated.input(z.object({ id: z.uuid() })).query(({ ctx, input }) => {
      const activity = engine.store.work.activity(ctx.owner, input.id);
      if (!activity) throw new TRPCError({ code: 'NOT_FOUND', message: '工作不存在' });
      return { ...activity, steps: engine.store.work.progress(ctx.owner, activity.stepIds), files: activity.fileIds.map(id => engine.store.file(ctx.owner, id)).filter((f): f is NonNullable<typeof f> => !!f), tasks: activity.taskIds.map(id => engine.store.task(ctx.owner, id)).filter((t): t is NonNullable<typeof t> => !!t) };
    }),
    taskProgress: authenticated.input(z.object({ taskId: z.uuid() })).query(({ ctx, input }) => {
      if (!engine.store.task(ctx.owner, input.taskId)) throw new TRPCError({ code: 'NOT_FOUND' });
      const rows = engine.store.all<{ data: string; created_at: string }>(`SELECT d.data,d.created_at FROM debug d
        JOIN conversations c ON c.id=d.conversation_id WHERE d.owner=? AND c.owner=? AND c.task_id=? ORDER BY d.id`, ctx.owner, ctx.owner, input.taskId);
      const steps = new Map<string, { id: string; description: string; completed: boolean; createdAt: string }>();
      for (const row of rows) {
        const data = JSON.parse(row.data);
        for (const tool of Array.isArray(data?.tools) ? data.tools : []) {
          if (typeof tool?.id !== 'string') continue;
          let args = tool.arguments;
          if (typeof args === 'string') { try { args = JSON.parse(args); } catch { continue; } }
          if (typeof args?.description !== 'string' || !args.description.trim()) continue;
          steps.set(tool.id, { id: tool.id, description: args.description.trim(), completed: tool.status === 'done' || tool.status === 'error' || tool.status === 'cancelled', createdAt: steps.get(tool.id)?.createdAt ?? row.created_at });
        }
      }
      return [...steps.values()];
    }),
    channelEvents: authenticated.query(({ ctx }) => engine.store.channelEvents(ctx.owner)),
    rules: authenticated.query(({ ctx }) => ({ rules: engine.store.rules(ctx.owner) })),
    addRule: authenticated.input(z.object({ text: z.string().min(1).max(500) })).mutation(({ ctx, input }) => ({
      rule: engine.store.addRule(ctx.owner, input.text),
    })),
    updateRule: authenticated.input(z.object({ ruleId: z.uuid(), text: z.string().min(1).max(500) })).mutation(({ ctx, input }) => {
      const rule = engine.store.updateRule(ctx.owner, input.ruleId, input.text);
      if (!rule) throw new TRPCError({ code: 'NOT_FOUND', message: '规则不存在' });
      return { rule };
    }),
    deleteRule: authenticated.input(z.object({ ruleId: z.uuid() })).mutation(({ ctx, input }) => {
      if (!engine.store.deleteRule(ctx.owner, input.ruleId)) throw new TRPCError({ code: 'NOT_FOUND', message: '规则不存在' });
      return { ok: true };
    }),
    pushTokens: authenticated.query(({ ctx }) => ({
      baseUrl: engine.config.publicUrl,
      tokens: engine.store.pushTokens(ctx.owner).map(item => ({
        id: item.id, label: item.label, enabled: item.enabled,
        createdAt: item.createdAt, lastUsedAt: item.lastUsedAt,
        url: item.token ? `${engine.config.publicUrl}/api/push/${item.token}` : '',
      })),
    })),
    /** Mint a new push token and return the secret. This is the only time the
     * secret is readable; it is shown once, alongside the full URL. */
    createPushToken: authenticated.input(z.object({ label: z.string().max(60).default('') })).mutation(({ ctx, input }) => {
      const created = engine.store.createPushToken(ctx.owner, input.label);
      engine.store.event(ctx.owner);
      return { id: created.id, label: created.label, createdAt: created.createdAt, token: created.token, url: pushUrl(engine, created.token) };
    }),
    rotatePushToken: authenticated.input(z.object({ tokenId: z.uuid() })).mutation(({ ctx, input }) => {
      const rotated = engine.store.rotatePushToken(ctx.owner, input.tokenId);
      if (!rotated) throw new TRPCError({ code: 'NOT_FOUND', message: '推送地址不存在' });
      engine.store.event(ctx.owner);
      return { id: input.tokenId, token: rotated.token, url: pushUrl(engine, rotated.token) };
    }),
    setPushTokenEnabled: authenticated.input(z.object({ tokenId: z.uuid(), enabled: z.boolean() })).mutation(({ ctx, input }) => {
      if (!engine.store.enablePushToken(ctx.owner, input.tokenId, input.enabled)) throw new TRPCError({ code: 'NOT_FOUND', message: '推送地址不存在' });
      engine.store.event(ctx.owner);
      return { ok: true };
    }),
    deletePushToken: authenticated.input(z.object({ tokenId: z.uuid() })).mutation(({ ctx, input }) => {
      if (!engine.store.deletePushToken(ctx.owner, input.tokenId)) throw new TRPCError({ code: 'NOT_FOUND', message: '推送地址不存在' });
      engine.store.event(ctx.owner);
      return { ok: true };
    }),
    changes: authenticated.input(z.object({ lastEventId: z.string().nullish() }).optional()).subscription(async function* ({ ctx, input, signal }) {
      const store = engine.store;
      let cursor = Number(input?.lastEventId ?? 0); if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = 0;
      while (!signal?.aborted) {
        let wake!: () => void;
        const waiting = new Promise<void>(resolve => { wake = resolve; });
        store.changes.once(ctx.owner, wake);
        signal?.addEventListener('abort', wake, { once: true });
        const timer = setTimeout(wake, 15000);
        try {
          const events = store.all<{ sequence: number; kind: string }>('SELECT sequence,kind FROM events WHERE owner=? AND sequence>? ORDER BY sequence LIMIT 200', ctx.owner, cursor);
          if (events.length) for (const event of events) { cursor = event.sequence; yield tracked(String(cursor), { kind: event.kind }); }
          else await waiting;
        } finally { clearTimeout(timer); store.changes.removeListener(ctx.owner, wake); signal?.removeEventListener('abort', wake); }
      }
    }),
  });
}
export type AppRouter = ReturnType<typeof createRouter>;

function pushUrl(engine: Engine, token: string): string {
  return `${engine.config.publicUrl}/api/push/${token}`;
}

export function context(request: FastifyRequest, engine: Engine): Context { return { owner: engine.store.authenticate(request.cookies.pa_session), engine }; }
