import { getBrowserCapability, BrowserDisabledError, type ContextAttachment } from '@blade-hq/agent-client';
import { FEISHU, readQuestionnaire } from './connector-questionnaire.js';
import { questionnaireView, saveQuestionnaire, questionnaireAnswers } from './connector-settings.js';
import { interfaceContext } from './interface-context.js';
import { subscriptionInput } from './event-subscriptions.js';
import { ModError } from './mod-store.js';
import { CardError } from './cards.js';
import { previewCardData } from '../shared/cards.js';
import { modConfig, modSelection, modBinding, modActionInput, modView } from '../shared/mod.js';
import { BladeApiError } from '@blade-hq/agent-client';
import { listDevices } from './devices.js';
import { connectorConnectionFailure } from './connector-errors.js';
import { deviceContext } from './device-context.js';
import { readConnectorCard, completeConnectorCard, startCardAuthorization, assertCardAuthorization, refreshCardAuthorization } from './connector-cards.js';
import { initTRPC, TRPCError, tracked } from '@trpc/server';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { id } from './store.js';
import type { Engine } from './engine.js';
import { cancelAuthorization, cleanupExpiredAuthorizations, queueBrowserCleanup, reconcileBrowserSessions } from './connector-authorization.js';
import { connectorCatalog, connectorName, connectorUpdate, connectionPath, projectConnection } from './connectors.js';
import { attentionPreferences, attentionInterval } from './attention-settings.js';
import { ScheduleError } from './schedules.js';
import { availableModels, REASONING_LEVELS } from './model-settings.js';
import { QuestionError } from './questions.js';
import { currentManagedAuthorization, managedPushIdentity, matchesPushIdentity, managedPushEndpoints, setPushFrequency } from './managed-push.js';
import { freezeInputTime, inputTimeZone } from './input-time.js';
import { FeishuBotError } from './feishu-bots.js';
import { queueUserInput } from './user-input.js';

const deviceInput = z.object({ hostname: z.string().min(1).max(255), os: z.enum(['windows','darwin','linux']), arch: z.string().min(1).max(32) });

export interface Context { owner?: string; actor?: string; sourceVerified?: boolean; engine: Engine }
const t = initTRPC.context<Context>().create({ sse: { ping: { enabled: true, intervalMs: 10000 }, client: { reconnectAfterInactivityMs: 25000 } } });
// A logged-in parent switching to a child is a human web operation. I-B checks
// persistent command provenance in model tools, not actor===owner on web routes.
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
async function questionResult<T>(action: () => T): Promise<Awaited<T>> {
  try { return await action(); }
  catch (error) {
    if (error instanceof QuestionError) throw new TRPCError({ code: error.code, message: error.message });
    throw error;
  }
}
async function botResult<T>(action: () => T): Promise<Awaited<T>> {
  try { return await action(); }
  catch (error) {
    if (error instanceof FeishuBotError) throw new TRPCError({ code: error.code, message: error.message });
    throw error;
  }
}
const botAssistant = z.object({ assistantId: z.uuid() });
export function createRouter(engine: Engine) {
  const modChange = <T>(owner: string, verb: string, work: () => T, modId?: string) => engine.store.transaction(() => {
    const result = work();
    const mod = (modId ? engine.store.mods.get(owner, modId) : result) as { id: string; revision: number; archived: boolean; config: {name: string} };
    engine.store.uiEvents.record(owner, `用户在工作界面${verb}「${mod.config.name}」（${mod.id}），版本 ${mod.revision}，${mod.archived ? '已归档' : '使用中'}`);
    return result;
  });
  const chat = (owner: string, conversationId?: string) => {
    try { return engine.store.interactive(owner, conversationId); }
    catch { throw new TRPCError({code:'NOT_FOUND',message:'找不到此对话'}); }
  };
  const assistant = (owner: string, conversationId: string) => {
    const conversation=chat(owner,conversationId);
    if(conversation.role!=='assistant') throw new TRPCError({code:'NOT_FOUND',message:'找不到此助理'});
    return conversation;
  };
  const messageScope = (owner: string, messageId: string) => {
    const row=engine.store.get<{source:string|null}>('SELECT source FROM messages WHERE owner=? AND id=?',owner,messageId);
    return row?.source && engine.store.get("SELECT id FROM conversations WHERE id=? AND role='assistant'",row.source) ? row.source : undefined;
  };
  return t.router({
    feishuBot: authenticated.input(botAssistant).query(({ ctx, input }) => botResult(() => engine.feishuBots.read(ctx.owner, input.assistantId))),
    createFeishuBot: authenticated.input(botAssistant.extend({ requestId: z.uuid(), timeZone: inputTimeZone.default('UTC') })).mutation(({ ctx, input }) => botResult(() => engine.feishuBots.create(ctx.owner, input.assistantId, input.requestId, input.timeZone))),
    authorizeFeishuBot: authenticated.input(botAssistant.extend({
      action: z.enum(['app', 'authorize', 'permissions', 'poll', 'cancel', 'check', 'finish']),
      options: z.object({ attempt_id: z.string().min(1).max(200).optional(), expected_connection_id: z.string().min(1).max(200).optional(), capabilities: z.array(z.string()).optional(), enable: z.boolean().optional() }).optional(),
    })).mutation(({ ctx, input }) => botResult(() => engine.feishuBots.authorize(ctx.owner, input.assistantId, input.action, input.options))),
    pauseFeishuBot: authenticated.input(botAssistant).mutation(({ ctx, input }) => botResult(() => engine.feishuBots.lifecycle(ctx.owner, input.assistantId, 'pause'))),
    resumeFeishuBot: authenticated.input(botAssistant).mutation(({ ctx, input }) => botResult(() => engine.feishuBots.lifecycle(ctx.owner, input.assistantId, 'resume'))),
    disconnectFeishuBot: authenticated.input(botAssistant).mutation(({ ctx, input }) => botResult(() => engine.feishuBots.lifecycle(ctx.owner, input.assistantId, 'disconnect'))),
    assistants: authenticated.query(({ctx})=>engine.store.assistants(ctx.owner)),
    createAssistant: authenticated.input(z.object({name:z.string().trim().min(1).max(80)})).mutation(({ctx,input})=>{
      const conversation=engine.store.createConversation(ctx.owner,input.name,null,'assistant');
      engine.store.event(ctx.owner); return {id:conversation.id,title:conversation.title};
    }),
    renameAssistant: authenticated.input(z.object({id:z.uuid(),name:z.string().trim().min(1).max(80)})).mutation(({ctx,input})=>{
      assistant(ctx.owner,input.id);
      engine.store.run('UPDATE conversations SET title=? WHERE id=?',input.name,input.id);
      engine.store.event(ctx.owner);return {ok:true};
    }),
    deleteAssistant: authenticated.input(z.object({id:z.uuid()})).mutation(async({ctx,input})=>{
      const conversation=assistant(ctx.owner,input.id);
      engine.feishuBots.stop(ctx.owner, conversation.id);
      await engine.blade.retire(conversation);
      engine.questions.closeConversation(conversation.id);
      engine.store.transaction(()=>{
        engine.store.run("UPDATE commands SET status='cancelled' WHERE conversation_id=? AND status IN ('pending','sent')",conversation.id);
        engine.store.run("UPDATE activity_runs SET status='interrupted',reported=1 WHERE conversation_id=? AND status IN ('pending','running','waiting_for_input','steered')",conversation.id);
        engine.store.run("UPDATE conversations SET archived=1,status='interrupted' WHERE id=?",conversation.id);
        engine.store.event(ctx.owner);
      });
      return {ok:true};
    }),
    subscriptions: authenticated.query(({ ctx }) => engine.events.list(ctx.owner)),
    saveSubscription: authenticated.input(subscriptionInput.extend({ id: z.uuid().optional(), revision: z.number().int().nonnegative().default(0) })).mutation(({ ctx, input }) => engine.store.uiEvents.change(ctx.owner, (result) => `用户在事件页${input.enabled ? '启用或修改' : '停用'}订阅（${result.id}），来源「${input.sourceRef}」；条件：${JSON.stringify(input.condition)}；关联：${JSON.stringify(input.workRefs)}`, () => engine.events.save(ctx.owner, input, input.id, input.revision))),
    subscriptionSamples: authenticated.input(z.object({ id: z.uuid().optional() })).query(({ ctx, input }) => ({ events: engine.store.channelEvents(ctx.owner, 20), decisions: engine.events.decisions(ctx.owner, input.id) })),
    modPreferences: authenticated.input(z.object({id:z.uuid()})).query(({ctx,input})=>engine.store.mods.preferences(ctx.owner,input.id)),
    saveModPreferences: authenticated.input(z.object({id:z.uuid(),revision:z.number().int().nonnegative(),view:modView})).mutation(({ctx,input})=>engine.store.mods.savePreferences(ctx.owner,input.id,input.revision,input.view)),
    organizations: authenticated.query(({ ctx }) => engine.store.organizations.list(ctx.owner)),
    organizationCreate: authenticated.input(z.object({ name: z.string().trim().min(1).max(100) })).mutation(({ ctx, input }) => engine.store.organizations.create(ctx.owner, input.name)),
    organizationDatasets: authenticated.input(z.object({ id: z.uuid() })).query(({ ctx, input }) => engine.store.organizations.datasets(ctx.owner, input.id)),
    organizationMembers: authenticated.input(z.object({ id: z.uuid() })).query(({ ctx, input }) => engine.store.organizations.members(ctx.owner, input.id)),
    organizationInvite: authenticated.input(z.object({ id: z.uuid() })).mutation(({ ctx, input }) => engine.store.organizations.invite(ctx.owner, input.id)),
    organizationAccept: authenticated.input(z.object({ token: z.string().min(20).max(100) })).mutation(({ ctx, input }) => engine.store.organizations.accept(ctx.owner, input.token)),
    organizationRevokeInvite: authenticated.input(z.object({ id: z.uuid(), invitationId: z.uuid() })).mutation(({ ctx, input }) => engine.store.organizations.revokeInvite(ctx.owner, input.id, input.invitationId)),
    organizationMembership: authenticated.input(z.object({ id: z.uuid(), userId: z.string().min(1).max(200), role: z.enum(['admin','member']).nullable() })).mutation(({ ctx, input }) => engine.store.organizations.membership(ctx.owner, input.id, input.userId, input.role)),
    modPublish: authenticated.input(z.object({ organizationId: z.uuid(), modId: z.uuid(), shared: z.array(z.object({ id: z.uuid(), writable: z.boolean() })).max(24) })).mutation(({ ctx, input }) => engine.store.organizations.publish(ctx.owner, input.organizationId, input.modId, input.shared)),
    modPublications: authenticated.input(z.object({ organizationId: z.uuid() })).query(({ ctx, input }) => engine.store.organizations.publications(ctx.owner, input.organizationId)),
    modInstall: authenticated.input(z.object({ publicationId: z.uuid() })).mutation(({ ctx, input }) => modChange(ctx.owner, '安装共享工作界面', () => engine.store.organizations.install(ctx.owner, input.publicationId))),
    modShareData: authenticated.input(z.object({ organizationId: z.uuid(), dataset: z.uuid(), writable: z.boolean().nullable() })).mutation(({ ctx, input }) => engine.store.organizations.share(ctx.owner, input.organizationId, input.dataset, input.writable)),
    demoApprove: authenticated.input(z.object({ binding: modBinding, planId: z.uuid(), allowed: z.array(z.enum(['transfer','notify'])).max(2) })).mutation(({ ctx, input }) => engine.store.modData.approveDemo(ctx.owner, input.binding, input.planId, input.allowed, true)),
    modData: authenticated.input(modBinding).query(({ ctx, input }) => engine.store.modData.snapshot(ctx.owner, input)),
    modInvoke: authenticated.input(modActionInput).mutation(({ ctx, input }) => engine.store.modData.invoke(ctx.owner, input, undefined, true)),
    modDraft: authenticated.input(z.object({ id: z.uuid() })).query(({ ctx, input }) => engine.store.mods.draft(ctx.owner, input.id)),
    modDrafts: authenticated.query(({ ctx }) => engine.store.mods.drafts(ctx.owner)),
    modComponent: authenticated.input(z.object({ id: z.uuid(), version: z.number().int().positive() })).query(({ ctx, input }) => engine.store.mods.component(ctx.owner, input.id, input.version)),
    enableMod: authenticated.input(z.object({ draftId: z.uuid() })).mutation(({ ctx, input }) => modChange(ctx.owner, '启用版本', () => engine.store.mods.enable(ctx.owner, input.draftId))),
    mods: authenticated.query(({ ctx }) => engine.store.mods.list(ctx.owner)),
    createMod: authenticated.input(modConfig).mutation(({ ctx, input }) => modChange(ctx.owner, '创建', () => engine.store.mods.create(ctx.owner, input))),
    updateMod: authenticated.input(z.object({ id: z.uuid(), revision: z.number().int().positive(), config: modConfig })).mutation(({ ctx, input }) => modChange(ctx.owner, '修改', () => engine.store.mods.update(ctx.owner, input.id, input.revision, input.config))),
    restoreMod: authenticated.input(z.object({ id: z.uuid(), revision: z.number().int().positive(), target: z.number().int().positive() })).mutation(({ ctx, input }) => modChange(ctx.owner, '恢复版本', () => engine.store.mods.restore(ctx.owner, input.id, input.revision, input.target))),
    copyMod: authenticated.input(z.object({id:z.uuid()})).mutation(({ctx,input})=>modChange(ctx.owner, '复制', () => engine.store.mods.copy(ctx.owner,input.id))),
    archiveMod: authenticated.input(z.object({ id: z.uuid(), archived: z.boolean() })).mutation(({ ctx, input }) => modChange(ctx.owner, '调整归档状态', () => engine.store.mods.archive(ctx.owner, input.id, input.archived), input.id)),
    devices: authenticated.query(({ ctx }) => listDevices(engine.blade.client(ctx.owner))),
    connectorRules: authenticated.input(z.object({ name: connectorName })).query(({ctx,input}) => engine.blade.client(ctx.owner).connectors.rules(input.name)),
    updateConnectorRules: authenticated.input(z.object({name: connectorName, set: z.record(z.string(), z.enum(['allow','off']))})).mutation(({ctx,input}) => engine.blade.client(ctx.owner).connectors.updateRules(input.name,input.set)),
    connectorDeviceAuthorization: authenticated.input(z.object({ name: connectorName })).query(async ({ ctx, input }) => {
      const view = await engine.blade.client(ctx.owner).connectors.authorization(input.name);

      engine.wake();
      return view;
    }),
    connectorAuthorizationPlan: authenticated.input(z.object({ name: connectorName, capabilities: z.array(z.string().max(100)).max(512) })).mutation(async ({ ctx, input }) => {
      return engine.blade.client(ctx.owner).connectors.authorizationPlan(input.name, input.capabilities);
    }),
    connectorDiagnostics: authenticated.input(z.object({ name: connectorName })).query(async ({ ctx, input }) => {
      return engine.blade.client(ctx.owner).connectors.diagnostics(input.name);
    }),
    authorizeDeviceConnector: authenticated.input(z.object({
      name: connectorName,
      messageId: z.uuid().optional(),
      action: z.enum(['authorize', 'credentials', 'permissions', 'app', 'user', 'poll', 'finish', 'bind', 'cancel', 'check', 'pause', 'resume', 'remove']),
      email: z.string().min(1).max(254).optional(),
      authorization_code: z.string().min(1).max(256).optional(),
      expected_connection_id: z.string().min(1).max(200).optional(),
      capabilities: z.array(z.string().max(100)).max(512).optional(),
      attempt_id: z.string().max(200).optional(),
      enable: z.boolean().optional(),
    })).mutation(async ({ ctx, input }) => {
      const client = engine.blade.client(ctx.owner);
      const name = input.name;
      if(input.messageId && input.action==='authorize') return startCardAuthorization(engine,ctx.owner,input.messageId,name,{capabilities:input.capabilities,attempt_id:input.attempt_id,enable:input.enable,expected_connection_id:input.expected_connection_id});
      if(input.messageId) {
        const required=await assertCardAuthorization(engine,ctx.owner,input.messageId,input.action==='authorize'||input.action==='permissions'||input.action==='credentials');
        if ((engine.store.get<{name:string}>('SELECT name FROM connector_cards WHERE message_id=?',input.messageId))?.name !== name) throw new TRPCError({code:"BAD_REQUEST",message:"授权任务不属于此连接器"});
        // A PA card's link is also delivered to Feishu. Closing the web dialog
        // must leave that consent attempt alive until it expires naturally.
        if(input.action==='cancel') {engine.wake();return client.connectors.authorization(name);}
        if(required) input.expected_connection_id=required.connection_id;
        if(required && (input.action==='authorize' || input.action==='permissions')) input.capabilities=JSON.parse(required.capabilities);
      }

      if (input.action === 'bind') {
        // 订阅绑定独立于本人读取授权与 BA 启用，由 SW 核验接收能力。
        if (!engine.config.publicUrl) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: '请先由管理员配置 PA 对外地址。' });
        const current = await currentManagedAuthorization(engine,ctx.owner,name);
        const identity = managedPushIdentity(current);
        if (!current?.connection_id || current.error || !identity) throw new TRPCError({code:'PRECONDITION_FAILED',message:'请先确认当前连接后再接入助手消息。'});
        if (current.subscription_state==='paused') throw new TRPCError({code:'PRECONDITION_FAILED',message:'向助手推送已暂停，请先在连接器中恢复后再更新地址。'});
        if (input.expected_connection_id && input.expected_connection_id !== current.connection_id) throw new TRPCError({code:'CONFLICT',message:'连接已变化，请刷新后重试'});
        const dedicated = engine.store.ensureManagedPushToken(ctx.owner,current.connection_id,name,identity.platform);
        const token = dedicated.token;
        const bound = await client.connectors.authorize(name, 'bind', `${engine.config.publicUrl.replace(/\/$/, '')}/api/push/${token}`);
        if (bound.connection_id!==current.connection_id || (!bound.error && (!managedPushIdentity(bound) || !matchesPushIdentity(identity,managedPushIdentity(bound)!)))) throw new TRPCError({code:'CONFLICT',message:'连接已变化，请刷新并重试绑定。'});
        if (!bound.error && bound.delivery_bound && bound.subscription_state!=='paused') engine.store.markManagedPushBound(ctx.owner,current.connection_id,dedicated.id);
        return bound;
      }
      const result = await client.connectors.authorize(name, input.action, undefined, {
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.authorization_code !== undefined ? { authorization_code: input.authorization_code } : {}),
        ...(input.capabilities ? { capabilities: input.capabilities } : {}),
        ...(input.attempt_id ? { attempt_id: input.attempt_id } : {}),
        ...(input.enable !== undefined ? { enable: input.enable } : {}),
        ...(input.expected_connection_id ? { expected_connection_id: input.expected_connection_id } : {}),
      }).catch(error => {
        if (input.action !== 'credentials') throw error;
        // BA 的业务文案已脱敏；不把 SDK 响应、请求输入或异常 cause 交给日志。
        throw new TRPCError({code:'BAD_REQUEST',message:error instanceof BladeApiError ? error.message : '邮箱连接未完成，请稍后重试'});
      });
      if(input.messageId && !result.error && ['authorize','credentials','permissions','poll','finish'].includes(input.action)) engine.store.run('UPDATE connector_card_requirements SET started=1 WHERE message_id=?',input.messageId);
      if(input.messageId && !result.error && input.action==='check') await refreshCardAuthorization(engine,ctx.owner,input.messageId);
      if (input.action==='remove' && input.expected_connection_id && !result.error && result.phase==='disconnected' && !result.connection_id) engine.store.deleteManagedPushToken(ctx.owner,input.expected_connection_id);
      if (input.action==='pause' || input.action==='resume' || input.action==='remove') engine.store.event(ctx.owner,'push');

      engine.wake();
      return result;
    }),
    connectorCard: authenticated.input(z.object({ messageId: z.uuid() })).query(({ ctx, input }) => readConnectorCard(engine, ctx.owner, input.messageId)),
    completeConnectorCard: authenticated.input(z.object({ messageId: z.uuid() })).mutation(({ ctx, input }) => completeConnectorCard(engine, ctx.owner, input.messageId)),
    mcpApps: t.router({
      get: authenticated.input(z.object({ cardId: z.uuid() })).query(async ({ ctx, input }) => {
        const card = engine.store.mcpAppCard(ctx.owner, input.cardId);
        if (!card) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到对应的应用卡片' });
        try {
          return await engine.blade.client(ctx.owner).sessions.getMcpApp(card.ba_session_id, card.source_id);
        } catch (error) {
          if (error instanceof BladeApiError) {
            if (error.status === 404) throw new TRPCError({ code: 'NOT_FOUND', message: error.message || '应用卡片留档不存在' });
            if (error.status === 403) throw new TRPCError({ code: 'FORBIDDEN', message: error.message || '无权访问该应用卡片' });
          }
          throw new TRPCError({ code: 'BAD_GATEWAY', message: '暂时无法加载应用卡片，请稍后重试' });
        }
      }),
      callTool: authenticated.input(z.object({
        cardId: z.uuid(),
        requestId: z.string().min(1).max(512),
        name: z.string().min(1).max(256),
        arguments: z.record(z.string(), z.unknown()).default({}),
      })).mutation(async ({ ctx, input }) => {
        const card = engine.store.mcpAppCard(ctx.owner, input.cardId);
        if (!card) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到对应的应用卡片' });
        try {
          const result = await engine.blade.client(ctx.owner).sessions.callMcpApp(card.ba_session_id, card.source_id, {
            request_id: input.requestId,
            name: input.name,
            arguments: input.arguments,
          });
          if (!result.replayed) engine.store.event(ctx.owner, `mcp-app:${card.id}`);
          return result;
        } catch (error) {
          if (error instanceof BladeApiError) {
            if (error.status === 404) throw new TRPCError({ code: 'NOT_FOUND', message: error.message || '应用卡片留档不存在' });
            if (error.status === 403) throw new TRPCError({ code: 'FORBIDDEN', message: error.message || '无权调用该应用工具' });
            if (error.status === 409) throw new TRPCError({ code: 'CONFLICT', message: error.message || '应用请求冲突或插件权限已撤销' });
            if (error.status === 422) throw new TRPCError({ code: 'BAD_REQUEST', message: error.message || '当前环境不支持该应用调用' });
          }
          throw new TRPCError({ code: 'BAD_GATEWAY', message: '应用工具调用未确认完成，请刷新后核对' });
        }
      }),
    }),
    cancelConnectorAuthorization: authenticated.input(z.object({ authorizationId: z.uuid() })).mutation(async ({ ctx, input }) => {
      try { await cancelAuthorization(engine, ctx.owner, input.authorizationId); return { ok: true }; }
      catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '登录窗口尚未关闭，请重试。' }); }
    }),
    startConnectorAuthorization: authenticated.input(z.object({ name: connectorName })).mutation(async ({ ctx, input }) => {
      try {
        const client = engine.blade.client(ctx.owner);
        // The SDK runs on the server with this PA user's identity; browser cookies are irrelevant.
        const initial = await client.connectors.read(input.name);
        if (initial.authorization?.type !== 'browser') throw new Error('not a browser connector');
        const { session_id } = await client.sessions.createSessionWithRequest({ intent: `PA 连接 ${initial.display_name || '应用账号'}`, memory_enabled: false });
        const authorizationId = id();
        engine.store.run('INSERT INTO connector_authorizations(id,owner,name,ba_id,expires) VALUES(?,?,?,?,?)', authorizationId, ctx.owner, input.name, session_id, Date.now() + 15 * 60_000);
        try {
        const { view } = await client.connectors.startBrowserAuthorization(input.name, session_id);
        const policy = await getBrowserCapability(client, session_id);
        if (!policy.enabled) throw new BrowserDisabledError(policy.source);
        const tabs = await client.json<{ data?: { id: string; url: string }[] }>('GET', `/api/sessions/${encodeURIComponent(session_id)}/browser/tabs`);
        const tab = tabs.data?.find(tab => tab.url === view.authorization?.url) ?? tabs.data?.find(tab => /^https?:/.test(tab.url));
        if (!tab) throw new Error('browser not ready');
        void cleanupExpiredAuthorizations(engine);
        return { authorizationId, view: projectConnection(view), browser: { conversationId: authorizationId, tabId: tab.id, title: `连接 ${view.display_name || '应用账号'}`, host: new URL(tab.url).hostname, status: 'waiting' } };
        } catch (error) { engine.store.run('UPDATE connector_authorizations SET expires=0 WHERE id=?', authorizationId); void cleanupExpiredAuthorizations(engine); throw error; }
      } catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '登录页面尚未准备好，请重试。' }); }
    }),
    connector: authenticated.input(z.object({ name: connectorName })).query(async ({ ctx, input }) => {
      try { const view = projectConnection(await engine.blade.client(ctx.owner).json<unknown>('GET', connectionPath(input.name))); engine.wake(); return view; }
      catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '无法读取连接信息，请刷新后重试。' }); }
    }),
    connectConnector: authenticated.input(connectorUpdate).mutation(async ({ ctx, input }) => {
      try {
        const client = engine.blade.client(ctx.owner);
        const current = projectConnection(await client.json<unknown>('GET', connectionPath(input.name)));
        const authorization = input.authorizationId ? engine.store.get<{ ba_id: string }>('SELECT ba_id FROM connector_authorizations WHERE id=? AND owner=? AND name=? AND expires>?', input.authorizationId, ctx.owner, input.name, Date.now()) : undefined;
        if (current.browserAuthorization && !authorization) throw new TRPCError({ code: 'BAD_REQUEST', message: '请在登录窗口中完成网页登录。' });
        if (input.authorizationId && !authorization) throw new TRPCError({ code: 'BAD_REQUEST', message: '登录窗口已过期，请重新连接。' });
        const result = projectConnection(await client.json<unknown>('PUT', connectionPath(input.name), { expected_revision: input.expected_revision, set: input.set, remove: input.remove, ...(authorization ? { session_id: authorization.ba_id } : {}) }));
        if (result.connection.status !== 'connected') throw new Error('unconfirmed');
        if (authorization) engine.store.transaction(() => {
          const previous = engine.store.get<{ ba_id: string }>('SELECT ba_id FROM connector_browser_sessions WHERE owner=? AND name=?', ctx.owner, input.name);
          // A connected connector may retain this browser session in private state.
          // Keep exactly one managed session per connection, until disconnect/replacement.
          engine.store.run('INSERT INTO connector_browser_sessions(owner,name,ba_id) VALUES(?,?,?) ON CONFLICT(owner,name) DO UPDATE SET ba_id=excluded.ba_id', ctx.owner, input.name, authorization.ba_id);
          engine.store.run('DELETE FROM connector_authorizations WHERE id=?', input.authorizationId!);
          if (previous && previous.ba_id !== authorization.ba_id) queueBrowserCleanup(engine.store, ctx.owner, input.name, previous.ba_id);
        });
        engine.wake();
        return { connected: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError(await connectorConnectionFailure(error));
      }
    }),
    disconnectConnector: authenticated.input(z.object({ name: connectorName })).mutation(async ({ ctx, input }) => {
      try {
        const result = await engine.blade.client(ctx.owner).json<{ connection: { status: string } }>('DELETE', connectionPath(input.name));
        if (result.connection.status !== 'disconnected') throw new Error('unconfirmed');
        engine.store.transaction(() => {
          const browser = engine.store.get<{ ba_id: string }>('SELECT ba_id FROM connector_browser_sessions WHERE owner=? AND name=?', ctx.owner, input.name);
          if (browser) { queueBrowserCleanup(engine.store, ctx.owner, input.name, browser.ba_id); engine.store.run('DELETE FROM connector_browser_sessions WHERE owner=? AND name=?', ctx.owner, input.name); }
        });
        void cleanupExpiredAuthorizations(engine);
        return { disconnected: true };
      } catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '断开结果尚未确认，请刷新连接状态后重试。' }); }
    }),
    deleteConnector: authenticated.input(z.object({ name: connectorName })).mutation(async ({ ctx, input }) => {
      if (!input.name.startsWith('connector.personal.')) throw new TRPCError({ code: 'FORBIDDEN', message: '内置连接器不能删除。' });
      try {
        const client = engine.blade.client(ctx.owner);
        const catalog = connectorCatalog.parse(await client.connectors.list());
        const connector = catalog.connectors.find(item => item.name === input.name);
        if (!connector) throw new TRPCError({ code: 'NOT_FOUND', message: '连接器不存在，请刷新列表。' });
        if (connector.source !== 'personal') throw new TRPCError({ code: 'FORBIDDEN', message: '只能删除自己的个人连接器。' });
        if (connector.connection.status !== 'disconnected') throw new TRPCError({ code: 'CONFLICT', message: '请先断开连接，再删除连接器。' });
        const result = await client.connectors.delete(input.name);
        if (result.name !== input.name) throw new Error('unconfirmed');
        engine.store.transaction(() => {
          const browser = engine.store.get<{ ba_id: string }>('SELECT ba_id FROM connector_browser_sessions WHERE owner=? AND name=?', ctx.owner, input.name);
          if (browser) { queueBrowserCleanup(engine.store, ctx.owner, input.name, browser.ba_id); engine.store.run('DELETE FROM connector_browser_sessions WHERE owner=? AND name=?', ctx.owner, input.name); }
          engine.store.run('UPDATE connector_authorizations SET expires=0 WHERE owner=? AND name=?', ctx.owner, input.name);
        });
        void cleanupExpiredAuthorizations(engine);
        return { deleted: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({ code: 'BAD_GATEWAY', message: '删除结果尚未确认，请刷新连接器列表后重试。' });
      }
    }),
    connectors: authenticated.query(async ({ ctx }) => {
      try {
        const response = await engine.blade.client(ctx.owner).json<unknown>('GET', '/api/connectors');
        const catalog = connectorCatalog.parse(response);
        reconcileBrowserSessions(engine.store, ctx.owner, catalog.connectors);
        engine.wake();
        return catalog;
      } catch {
        throw new TRPCError({ code: 'BAD_GATEWAY', message: '暂时无法读取连接器，请稍后刷新重试。' });
      }
    }),
    uiPreferences: authenticated.query(({ ctx }) => ({ developerMode: engine.store.userPreferences(ctx.owner).developerMode === true })),
    setDeveloperMode: authenticated.input(z.object({ enabled: z.boolean() }).strict()).mutation(({ ctx, input }) => {
      engine.store.saveUserPreferences(ctx.owner, { developerMode: input.enabled });
      engine.store.event(ctx.owner, 'preferences');
      return { developerMode: input.enabled };
    }),

    attention: t.router({
      preferences: authenticated.query(({ ctx }) => engine.attention.preferences(ctx.owner)),
      save: authenticated.input(attentionPreferences).mutation(({ ctx, input }) => engine.attention.save(ctx.owner, input)),
      interval: administrator.query(() => ({ intervalMinutes: engine.attention.interval() })),
      configure: administrator.input(attentionInterval).mutation(({ input }) => engine.attention.configure(input.intervalMinutes)),
    }),
    adminSessions: t.router({
      overview: administrator.query(() => engine.adminOverview()),
      killConversation: administrator.input(z.object({ conversationId: z.string().min(1) })).mutation(({ input }) => engine.adminKillConversation(input.conversationId)),
      clearPending: administrator.input(z.object({ conversationId: z.string().min(1).optional() }).optional()).mutation(({ input }) => engine.adminClearPending(input?.conversationId)),
    }),
    schedules: t.router({
      records: authenticated.input(z.object({ids:z.array(z.uuid()).min(1).max(100)})).query(({ctx,input}) => ctx.engine.store.messages(ctx.owner,undefined,input.ids.length,undefined,input.ids)),
      list: authenticated.query(({ctx}) => ctx.engine.schedules.list(ctx.owner, true)),
      get: authenticated.input(z.object({id:z.uuid()})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.get(ctx.owner,input.id))),
      update: authenticated.input(z.object({id:z.uuid(),action:z.enum(['stop','start','renew','delete'])})).mutation(({ctx,input}) => scheduleResult(() => {
        const old = ctx.engine.schedules.get(ctx.owner, input.id);
        const state = (value: typeof old) => ({ enabled: !!value.enabled, deleted: !!value.deleted, nextAt: value.next_at, dueAt: value.dueAt, cron: value.cron, expiresAt: value.expires_at });
        return ctx.engine.store.uiEvents.change(ctx.owner, result => `用户在安排页${({stop:'停止触发',start:'恢复',renew:'续开七天',delete:'删除'})[input.action]}「${old.title}」（${input.id}）；变更前：${JSON.stringify(state(old))}；变更后：${JSON.stringify(state(result))}`,
          () => ctx.engine.schedules.update(ctx.owner, input.id, {action:input.action}));
      })),
      runs: authenticated.input(z.object({id:z.uuid(),offset:z.number().int().min(0).default(0)})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.runs(ctx.owner,input.id,input.offset))),
      execution: authenticated.input(z.object({id:z.uuid()})).query(({ctx,input}) => scheduleResult(() => ctx.engine.schedules.execution(ctx.owner,input.id))),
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
    snapshot: authenticated.input(z.object({conversationId:z.uuid().optional()}).optional()).query(({ ctx,input }) => { const conversation=chat(ctx.owner,input?.conversationId); if(conversation.role==='main') engine.prepareMain(ctx.owner); return engine.snapshot(ctx.owner,conversation.role==='assistant'?conversation.id:undefined); }),
    retryConfiguration: authenticated.input(z.object({ conversationId: z.uuid() })).mutation(({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到对话' });
      engine.blade.retryConfiguration(conversation.id);
      engine.wake();
      return { ok: true };
    }),
    artifacts: authenticated.input(z.object({ limit: z.number().int().min(1).max(100).default(40), cursor: z.object({ createdAt: z.iso.datetime(), sequence: z.number().int().positive(), id: z.uuid() }).optional() })).query(({ ctx, input }) => engine.store.artifacts(ctx.owner, input.limit, input.cursor)),
    history: authenticated.input(z.object({ before: z.number().int().positive(),conversationId:z.uuid().optional() })).query(({ ctx, input }) => {const conversation=chat(ctx.owner,input.conversationId);return engine.feishuBots.projectMessages(ctx.owner,engine.store.messages(ctx.owner,input.before,100,conversation.role==='assistant'?conversation.id:undefined));}),
    reset: authenticated.input(z.object({ conversationId: z.uuid() })).mutation(async ({ ctx, input }) => {
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      if (engine.store.main(ctx.owner).id !== input.conversationId) throw new TRPCError({ code: 'CONFLICT', message: '助手已重置，请刷新页面' });
      await engine.reset(ctx.owner);
      return { ok: true };
    }),
    question: authenticated.input(z.object({ messageId: z.uuid() })).query(({ ctx, input }) => engine.questions.read(ctx.owner, input.messageId)),
    answerQuestion: authenticated.input(z.object({ messageId: z.uuid(), mod: modSelection.optional(), device: deviceInput.optional(), timeZone: inputTimeZone.optional(), answer: z.object({
      selections: z.record(z.string(), z.array(z.number().int().min(0)).max(4)).default({}),
      custom: z.record(z.string(), z.string().max(64000)).default({}),
      note: z.string().max(64000).optional(),
    }) })).mutation(async ({ ctx, input }) => {
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      const frozenTime = freezeInputTime(input.timeZone);
      const context = await deviceContext(engine.blade.client(ctx.owner), input.device);
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      return questionResult(() => engine.questions.queueAnswer(ctx.owner, input.messageId, input.answer, { ownerInput: ctx.sourceVerified === true, context, receivedAt: frozenTime.receivedAt, timeZone: frozenTime.timeZone, mod: input.mod }));
    }),
    send: authenticated.input(z.object({ page:z.enum(['chat','artifacts','schedules']).optional(), conversationId:z.uuid().optional(), mod: modSelection.optional(), requestId: z.uuid(), content: z.string().max(64000), attachments: z.array(z.uuid()).max(10).default([]), replyTo: z.uuid().optional(), timeZone: inputTimeZone.optional(), operationTarget: z.discriminatedUnion('kind', [z.object({ kind: z.literal('sandbox') }), z.object({ kind: z.literal('local') }), z.object({ kind: z.literal('computer'), computerId: z.string().min(1).max(255) })]).optional(), device: deviceInput.optional() })).mutation(async ({ ctx, input }) => {
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '正在重置助手，请稍候' });
      const store = engine.store;
      const target=chat(ctx.owner,input.conversationId);
      const scope=target.role==='assistant'?target.id:undefined;
      if(scope && input.mod) throw new TRPCError({code:'BAD_REQUEST',message:'助理对话不关联主会话的界面'});
      const checkOperationTarget = (messageId: string) => {
        if(messageScope(ctx.owner,messageId)!==scope) throw new TRPCError({code:'CONFLICT',message:'同一发送请求不能改投其他对话'});
        const source = store.get<{ payload: string }>("SELECT payload FROM commands WHERE owner=? AND kind='user' AND json_extract(payload,'$.messageId')=?", ctx.owner, messageId);
        if (source && JSON.stringify(JSON.parse(source.payload).modSource ?? null) !== JSON.stringify(input.mod ?? null)) throw new TRPCError({ code: 'CONFLICT', message: '同一发送请求不能变更 Mod 来源' });
        if (source && store.get<{conversation_id:string}>('SELECT conversation_id FROM commands WHERE owner=? AND kind=\'user\' AND json_extract(payload,\'$.messageId\')=?',ctx.owner,messageId)?.conversation_id!==target.id) throw new TRPCError({code:'CONFLICT',message:'同一发送请求不能改投其他对话'});
        const previous = store.messageOperationTarget(ctx.owner, messageId);
        const selected = input.operationTarget;
        if (previous && selected && (previous.kind !== selected.kind || selected.kind === 'computer' && previous.computerId !== selected.computerId)) {
          throw new TRPCError({ code: 'CONFLICT', message: '同一发送请求不能变更操作位置，请作为新消息发送。' });
        }
      };
      const existing = store.message(ctx.owner, input.requestId);
      if (existing) {
        checkOperationTarget(existing.id);
        if (existing.role !== 'user' || existing.content !== input.content || existing.reply_to !== (input.replyTo ?? null) || JSON.stringify(JSON.parse(existing.attachments).map((f: { id: string }) => f.id)) !== JSON.stringify(input.attachments)) throw new TRPCError({ code: 'CONFLICT', message: '同一发送请求不能变更内容' });
        return { messageId: existing.id };
      }
      if (!input.content.trim() && !input.attachments.length) throw new TRPCError({ code: 'BAD_REQUEST', message: '请输入消息或选择附件' });
      if (input.replyTo && messageScope(ctx.owner,input.replyTo)!==scope) throw new TRPCError({code:'BAD_REQUEST',message:'请引用当前对话中的消息'});
      if (input.replyTo && !store.message(ctx.owner, input.replyTo)) throw new TRPCError({ code: 'NOT_FOUND', message: '引用的消息不存在' });
      const attachments = input.attachments.map(fileId => { const file = store.file(ctx.owner, fileId); if (!file) throw new TRPCError({ code: 'NOT_FOUND', message: '附件不存在' }); return file; });
      const main = target;
      let modContext: ContextAttachment | undefined;
      try { modContext = scope ? undefined : store.mods.context(ctx.owner, input.mod, input.requestId); }
      catch(error){if(error instanceof ModError)throw new TRPCError({code:error.code,message:error.message});throw error;}
      const frozenTime = freezeInputTime(input.timeZone);
      const context = await deviceContext(engine.blade.client(ctx.owner), input.device, input.operationTarget);
      // A concurrent retry may have completed during device lookup.
      const raced = store.message(ctx.owner, input.requestId);
      if (raced) {
        checkOperationTarget(raced.id);
        if (raced.role !== 'user' || raced.content !== input.content || raced.reply_to !== (input.replyTo ?? null) || JSON.stringify(JSON.parse(raced.attachments).map((f: { id: string }) => f.id)) !== JSON.stringify(input.attachments)) throw new TRPCError({ code: 'CONFLICT', message: '同一发送请求不能变更内容' });
        return { messageId: input.requestId };
      }
      if (engine.isResetting(ctx.owner) || !store.conversation(main.id)) throw new TRPCError({ code: 'CONFLICT', message: '助手状态已变化，请重试' });
      const questionId = engine.questions.textTarget(ctx.owner, input.replyTo);
      if (questionId) return questionResult(() => engine.questions.queueAnswer(ctx.owner, questionId, { selections: {}, custom: { 0: input.content.trim() || '请参考我附上的文件。' } }, { ownerInput: ctx.sourceVerified === true, requestId: input.requestId, content: input.content, attachments, context, receivedAt: frozenTime.receivedAt, timeZone: frozenTime.timeZone, mod: input.mod }));
      queueUserInput(store, main, { messageId: input.requestId, content: input.content, attachments, replyTo: input.replyTo,
        ownerInput: ctx.sourceVerified === true, modSource: input.mod, modContext,
        receivedAt: frozenTime.receivedAt, timeZone: frozenTime.timeZone,
        operationTarget: context.data?.operationTarget as import('../shared/device.js').MessageOperationTarget | undefined,
        contextAttachments: [interfaceContext(store, ctx.owner, { source: context, replyTo: input.replyTo, modContext, page: input.page })],
      });
      engine.wake(); return { messageId: input.requestId };
    }),
    /**
     * Clicking a card action is just a user message with preset text, so it
     * enters the same queue, provenance and idempotency path as the composer.
     */
    answerCard: authenticated.input(z.object({ messageId: z.uuid(), actionId: z.string().min(1).max(40), requestId: z.uuid(), values: z.record(z.string().max(40), z.string().max(2000)).optional() })).mutation(async ({ ctx, input }) => {
      const store = engine.store;
      const message = store.message(ctx.owner, input.messageId);
      if (!message) throw new TRPCError({ code: 'NOT_FOUND', message: '卡片已失效' });
      const conversation = message.source ? store.conversation(message.source) : undefined;
      if (!conversation || conversation.owner !== ctx.owner || !['main', 'worker', 'assistant'].includes(conversation.role)) throw new TRPCError({ code: 'NOT_FOUND', message: '卡片已失效' });
      if (engine.isResetting(ctx.owner)) throw new TRPCError({ code: 'CONFLICT', message: '助手正在重置，请稍后重试' });
      // A retried click re-uses its own message id, so the second attempt is a no-op.
      const existing = store.message(ctx.owner, input.requestId);
      if (existing) return { messageId: existing.id };
      try {
        const result = store.transaction(() => {
          const claimed = store.cards.claim(ctx.owner, input.messageId, input.actionId, input.values);
          const messageId = input.requestId;
          queueUserInput(store, conversation, {
            messageId, content: claimed.action.text, attachments: [], replyTo: input.messageId,
            ownerInput: ctx.sourceVerified === true,
            contextAttachments: [interfaceContext(store, ctx.owner, {})],
          });
          return { messageId, label: claimed.action.label };
        });
        engine.wake(); return result;
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    cards: authenticated.query(({ ctx }) => engine.store.cards.list(ctx.owner)),
    cardMarket: authenticated.query(({ ctx }) => engine.store.cards.market(ctx.owner)),
    cardInstall: authenticated.input(z.object({ key: z.string().min(1).max(40) })).mutation(({ ctx, input }) => {
      try {
        return engine.store.uiEvents.change(ctx.owner, `用户在卡片市场安装了卡片（${input.key}）`, () => engine.store.cards.install(ctx.owner, input.key));
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    cardUninstall: authenticated.input(z.object({ key: z.string().min(1).max(40) })).mutation(({ ctx, input }) => {
      try {
        return engine.store.uiEvents.change(ctx.owner, `用户在卡片市场卸载了卡片（${input.key}）`, () => engine.store.cards.uninstall(ctx.owner, input.key));
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    cardSetEnabled: authenticated.input(z.object({ id: z.uuid(), enabled: z.boolean() })).mutation(({ ctx, input }) => {
      try {
        return engine.store.uiEvents.change(ctx.owner, result => `用户在设置中${input.enabled ? '启用' : '停用'}了卡片「${result.definition.name}」（${input.id}）`, () => engine.store.cards.setEnabled(ctx.owner, input.id, input.enabled));
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    /** The sample is debug data. It never changes how the assistant uses the card. */
    cardSaveSample: authenticated.input(z.object({ id: z.uuid(), sample: z.unknown().nullable() })).mutation(({ ctx, input }) => {
      try {
        const card = engine.store.cards.get(ctx.owner, input.id);
        const definition = { ...card.definition, ...(input.sample === null ? { sample: undefined } : { sample: input.sample }) };
        const saved = engine.store.cards.saveSample(ctx.owner, input.id, definition);
        return { card: saved };
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        if (error instanceof z.ZodError) throw new TRPCError({ code: 'BAD_REQUEST', message: error.issues.map(issue => issue.message).join('；') });
        throw error;
      }
    }),
    /**
     * Renders the card into the chat with the user's own sample data, without
     * waking the assistant. This is the "试发" path: instant and predictable,
     * because the data is already known and no model decision is involved.
     */
    cardPreview: authenticated.input(z.object({ id: z.uuid() })).mutation(({ ctx, input }) => {
      try {
        const card = engine.store.cards.get(ctx.owner, input.id);
        const main = engine.store.main(ctx.owner);
        const messageId = engine.store.insertMessage(ctx.owner, 'assistant', '', [], { source: main.id });
        engine.store.cards.publish(messageId, { cardType: card, definition: card.definition, data: previewCardData(card.definition) });
        engine.store.event(ctx.owner);
        return { messageId };
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    cardDelete: authenticated.input(z.object({ id: z.uuid() })).mutation(({ ctx, input }) => {
      try {
        return engine.store.uiEvents.change(ctx.owner, `用户在设置中删除了卡片（${input.id}）`, () => { engine.store.cards.remove(ctx.owner, input.id); return { deleted: true }; });
      } catch (error) {
        if (error instanceof CardError) throw new TRPCError({ code: error.code, message: error.message });
        throw error;
      }
    }),
    cancelPendingDelivery: authenticated.input(z.object({ conversationId: z.uuid(), commandId: z.uuid() })).mutation(async ({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner) throw new TRPCError({ code: 'NOT_FOUND', message: '操作不存在' });
      if (!await engine.cancelPendingDelivery(conversation, input.commandId)) throw new TRPCError({code:'CONFLICT',message:'原输入已经开始，未取消执行；如需停止请使用停止按钮'});
      return { requested: true };
    }),
    stopAssistant: authenticated.input(z.object({ conversationId: z.uuid(), executionId: z.string().min(1).max(200) })).mutation(async ({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner || !['main','assistant'].includes(conversation.role)) throw new TRPCError({ code: 'NOT_FOUND', message: '操作不存在' });
      const active = () => engine.store.get<{ execution_id: string }>("SELECT execution_id FROM activity_runs WHERE owner=? AND conversation_id=? AND task_id IS NULL AND execution_id IS NOT NULL AND status IN ('pending','running','waiting_for_input') ORDER BY rowid DESC LIMIT 1", ctx.owner, conversation.id)?.execution_id;
      if (active() !== input.executionId) throw new TRPCError({ code: 'CONFLICT', message: '当前操作已变化，请刷新后重试' });
      engine.interruptHistory(conversation.id);
      const session = await engine.blade.connect(conversation.id);
      if (active() !== input.executionId) throw new TRPCError({ code: 'CONFLICT', message: '当前操作已变化，请刷新后重试' });
      const result = await session.stop(input.executionId);
      if (result.status === 'error') throw new TRPCError({ code: 'BAD_GATEWAY', message: '停止未完成，请重试' });
      engine.wake(); return { requested: true };
    }),
    stopTask: authenticated.input(z.object({ taskId: z.uuid() })).mutation(({ ctx, input }) => {
      const task = engine.delegation.get(ctx.owner, input.taskId);
      if (!task) throw new TRPCError({ code: 'NOT_FOUND', message: '任务不存在' });
      if (!['queued','running','waiting'].includes(task.status)) return { task };
      return engine.store.transaction(() => {
        const stopped = engine.delegation.stop(ctx.owner, input.taskId);
        const recipient = engine.store.taskRecipient(ctx.owner, task.id);
        engine.store.command(ctx.owner, recipient, 'instruction', { content: `用户已明确停止工作「${task.title}」（taskId: ${task.id}）。保持这项工作停止，不重新创建或继续同一工作；其他工作照常推进。只有用户再次要求时才重开。`, workRefs: { taskId: task.id } });
        return { task: stopped };
      });
    }),
    debug: authenticated.input(z.object({ conversationId: z.uuid(), before: z.number().int().positive().optional() })).query(({ ctx, input }) => {
      const conversation = engine.store.conversation(input.conversationId);
      if (!conversation || conversation.owner !== ctx.owner) throw new TRPCError({ code: 'NOT_FOUND' });
      return engine.store.debugEntries(ctx.owner, conversation.id, input.before);
    }),
    workDetail: authenticated.input(z.object({ id: z.uuid() })).query(({ ctx, input }) => {
      const ledgerActivity = engine.store.ledger.activity(ctx.owner, input.id);
      const activity = ledgerActivity ?? engine.store.work.activity(ctx.owner, input.id);
      if (!activity) throw new TRPCError({ code: 'NOT_FOUND', message: '工作不存在' });
      return { ...activity, steps: ledgerActivity ? engine.store.ledger.steps(ctx.owner, input.id) : engine.store.work.progress(ctx.owner, activity.stepIds), files: activity.fileIds.map(id => engine.store.file(ctx.owner, id)).filter((f): f is NonNullable<typeof f> => !!f), tasks: ledgerActivity ? engine.store.ledger.tasks(ctx.owner, input.id) : activity.taskIds.map(id => engine.store.task(ctx.owner, id)).filter((t): t is NonNullable<typeof t> => !!t) };
    }),
    workToolDetail: authenticated.input(z.object({ activityId: z.uuid(), stepId: z.number().int().positive() })).query(({ ctx, input }) => {
      const detail = engine.store.ledger.toolDetail(ctx.owner, input.activityId, input.stepId) ?? engine.store.work.toolDetail(ctx.owner, input.activityId, input.stepId);
      if (!detail) throw new TRPCError({ code: 'NOT_FOUND', message: '未找到这一步的调用记录' });
      return detail;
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
    feishuForwarding: authenticated.query(({ctx}) => engine.feishuForwarding.status(ctx.owner)),
    setFeishuForwarding: authenticated.input(z.object({mode:z.enum(['off','needed','all'])})).mutation(({ctx,input})=>engine.feishuForwarding.set(ctx.owner,input.mode)),
    connectorQuestionnaire: authenticated.input(z.object({ name: z.literal(FEISHU) })).query(async ({ctx}) => {
      const definition = await readQuestionnaire(engine.blade.client(ctx.owner));
      return questionnaireView(engine, ctx.owner, definition);
    }),
    saveConnectorQuestionnaire: authenticated.input(z.object({name:z.literal(FEISHU),answers:questionnaireAnswers})).mutation(({ctx,input,signal}) => saveQuestionnaire(engine,ctx.owner,input.answers,signal)),
    rules: authenticated.query(({ ctx }) => ({ rules: engine.store.rules(ctx.owner) })),
    addRule: authenticated.input(z.object({ text: z.string().min(1).max(500), source: connectorName.optional() })).mutation(({ ctx, input }) => ({
      rule: engine.store.uiEvents.change(ctx.owner, `用户在设置中新增规则：${input.text}`, () => engine.store.addRule(ctx.owner, input.text, input.source)),
    })),
    updateRule: authenticated.input(z.object({ ruleId: z.uuid(), text: z.string().min(1).max(500), source: connectorName.optional() })).mutation(({ ctx, input }) => {
      return engine.store.uiEvents.change(ctx.owner, `用户在设置中修改规则（${input.ruleId}）：${input.text}`, () => {
        const rule = engine.store.updateRule(ctx.owner, input.ruleId, input.text, input.source);
        if (!rule) throw new TRPCError({ code: 'NOT_FOUND', message: '规则不存在' });
        return { rule };
      });
    }),
    deleteRule: authenticated.input(z.object({ ruleId: z.uuid() })).mutation(({ ctx, input }) => {
      const old = engine.store.rules(ctx.owner).find(rule => rule.id === input.ruleId);
      return engine.store.uiEvents.change(ctx.owner, `用户在设置中删除规则（${input.ruleId}）：${old?.text ?? ''}`, () => {
        if (!engine.store.deleteRule(ctx.owner, input.ruleId)) throw new TRPCError({ code: 'NOT_FOUND', message: '规则不存在' });
        return { ok: true };
      });
    }),
    pushTokens: authenticated.query(async ({ ctx }) => ({
      baseUrl: engine.config.publicUrl,
      tokens: await managedPushEndpoints(engine,ctx.owner),
    })),
    setPushFrequency: authenticated.input(z.object({connector:connectorName,connectionId:z.string().min(1).max(200),item:z.string().min(1).max(100).optional(),value:z.string().min(1).max(100).optional(),ack_reaction:z.boolean().optional()})).mutation(({ctx,input,signal}) => setPushFrequency(engine,ctx.owner,input,signal)),
    /** Mint a new push token and return the secret. This is the only time the
     * secret is readable; it is shown once, alongside the full URL. */
    createPushToken: authenticated.input(z.object({ label: z.string().max(60).default('') })).mutation(({ ctx, input }) => {
      const created = engine.store.createPushToken(ctx.owner, input.label);
      engine.store.event(ctx.owner);
      return { id: created.id, label: created.label, createdAt: created.createdAt, token: created.token, url: pushUrl(engine, created.token) };
    }),
    rotatePushToken: authenticated.input(z.object({ tokenId: z.uuid() })).mutation(({ ctx, input }) => {
      if(engine.store.managedPushToken(ctx.owner,input.tokenId)) throw new TRPCError({code:'FORBIDDEN',message:'此地址由连接器统一管理，请到连接器中操作。'});
      const rotated = engine.store.rotatePushToken(ctx.owner, input.tokenId);
      if (!rotated) throw new TRPCError({ code: 'NOT_FOUND', message: '推送地址不存在' });
      engine.store.event(ctx.owner);
      return { id: input.tokenId, token: rotated.token, url: pushUrl(engine, rotated.token) };
    }),
    setPushTokenEnabled: authenticated.input(z.object({ tokenId: z.uuid(), enabled: z.boolean() })).mutation(({ ctx, input }) => {
      if(engine.store.managedPushToken(ctx.owner,input.tokenId)) throw new TRPCError({code:'FORBIDDEN',message:'此地址由连接器统一管理，请到连接器中操作。'});
      if (!engine.store.enablePushToken(ctx.owner, input.tokenId, input.enabled)) throw new TRPCError({ code: 'NOT_FOUND', message: '推送地址不存在' });
      engine.store.event(ctx.owner);
      return { ok: true };
    }),
    deletePushToken: authenticated.input(z.object({ tokenId: z.uuid() })).mutation(({ ctx, input }) => {
      if(engine.store.managedPushToken(ctx.owner,input.tokenId)) throw new TRPCError({code:'FORBIDDEN',message:'此地址由连接器统一管理，请到连接器中操作。'});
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

/** The URL an external system posts events to. Shared with the assistant tools
 * so the address shown in settings and the one handed out in chat never differ. */
export function pushUrl(engine: Engine, token: string): string {
  return `${engine.config.publicUrl}/api/push/${token}`;
}

export function context(request: FastifyRequest, engine: Engine): Context { return { owner: engine.store.authenticate(request.cookies.pa_session), actor: engine.store.loginActor(request.cookies.pa_session), sourceVerified: engine.store.loginVerified(request.cookies.pa_session), engine }; }
