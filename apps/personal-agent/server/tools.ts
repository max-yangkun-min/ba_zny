import { subscriptionInput } from './event-subscriptions.js';
import { isMemoryTool } from './memory.js';
import { componentDefinition, modConfig, modBinding, modActionInput } from '../shared/mod.js';
import { executeModLogic } from './mod-execution.js';
import { CARD_LAYOUTS, cardDataSchema, cardDefinition, type CardLayout } from '../shared/cards.js';
import type { CardStore } from './cards.js';
import { connectorCatalog, connectorName } from './connectors.js';
import { scheduleInput, scheduleUpdateInput } from "./schedules.js";
import { getTextContent, isMcpAppData, type ProviderTool, type ProviderToolResult } from '@blade-hq/agent-client';
import { z } from 'zod';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { Engine } from './engine.js';
import { pushUrl } from './router.js';
import { managedPushEndpoints, setPushFrequency, PushFrequencyUnavailable } from './managed-push.js';
import { pushSettingsForTool } from './push-frequency-time.js';
import type { Attachment, Task } from '../shared/types.js';
import type { ConversationRow } from './store.js';
import { FeishuBotReadError, readBotSourceHistory } from './feishu-message-provider.js';

export const SETTINGS_WRITE_TOOLS = new Set(['add_rule','update_rule','delete_rule','set_push_frequency','subscription_save','subscription_delete','create_push_endpoint','set_feishu_forwarding','memory_replace']);

const requestId = z.string().min(8).max(160).describe('本次动作唯一 ID，重试原动作时复用同一 ID 和参数');
const MOD_OPEN_GUIDANCE = '从右上角「切换 Mod」选择界面；选择「默认助手」回到默认对话。';
const forwardedFiles = z.array(z.uuid()).max(10).optional().describe('转交给执行对话的用户附件 fileId 数组，执行前自动上传到该对话');
const attachment = z.object({
  name: z.string().min(1).max(200),
  mime: z.string().max(100).optional(),
  path: z.string().min(1).max(2048).optional().describe('当前执行对话的 BA 工作空间文件路径'),
  fileId: z.uuid().optional().describe('此前由本应用上传的文件 ID'),
  content: z.string().max(1024 * 1024).optional().describe('直接附上短文本文件内容'),
}).refine(a => [a.path, a.fileId, a.content].filter(v => v !== undefined).length === 1, 'path / fileId / content 必须且只能提供一项');
const cardInput = z.object({
  type: z.string().trim().min(1).max(80).describe('卡片类型：card_list 返回的 id 或名称'),
  data: z.unknown().describe('按卡片类型的字段要求填写的数据；结构与 card_list 返回的 dataShape 一致。引用图片或文件时用已发出来的附件文件 id，不要写网址或路径'),
});
const mcpAppRefInput = z.object({
  toolCallId: z.string().trim().min(1).max(128).optional().describe('产生该 MCP App 卡片的工具调用 ID'),
  sourceId: z.string().trim().min(1).max(128).optional().describe('该 MCP App 卡片的留档 sourceId（直接传工具结果中的 mcpApp.sourceId）'),
}).refine(v => Boolean(v.toolCallId || v.sourceId), 'toolCallId 或 sourceId 至少提供一项');
const message = z.object({ content: z.string().max(64000).default(''), attachments: z.array(attachment).max(10).default([]), card: cardInput.optional(), mcpApp: mcpAppRefInput.optional() });
const messageItem = z.union([z.string().min(1).max(64000), attachment, message]);
export const mimeFor = (name: string) => ({ html: 'text/html', htm: 'text/html', md: 'text/markdown', txt: 'text/plain', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', csv: 'text/csv', tsv: 'text/tab-separated-values', svg: 'image/svg+xml', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg', m4v: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac' }[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream');
const executions = new WeakMap<Engine, Map<string, Promise<Record<string, unknown>>>>();
const roleCatalogs = new WeakMap<Engine, Map<ConversationRow['role'], Map<string, ProviderTool>>>();

function roleCatalog(engine: Engine, role: ConversationRow['role']) {
  let catalogs = roleCatalogs.get(engine);
  if (!catalogs) {
    catalogs = new Map();
    roleCatalogs.set(engine, catalogs);
  }
  let catalog = catalogs.get(role);
  if (!catalog) {
    catalog = buildTools(engine, role);
    catalogs.set(role, catalog);
  }
  return catalog;
}

export function configurationToolNames(engine: Engine, role: ConversationRow['role']): string[] {
  const catalog = roleCatalog(engine, role);
  // Preserve the include_tools order so existing configurations keep their version.
  return allowedTools(role).filter(name => catalog.has(name));
}

export function providerTools(engine: Engine, owner: string): ProviderTool[] {
  const definitions = new Map<string, ProviderTool>();
  const route = toolRouter(engine);
  for (const role of ['main', 'worker', 'assistant'] as const) {
    for (const tool of roleCatalog(engine, role).values()) {
      if (!definitions.has(tool.name)) definitions.set(tool.name, tool);
    }
  }
  return [...definitions.values()].map(({ handler: _handler, ...definition }) => ({
    ...definition,
    async handler(input, context) {
      const current = engine.store.sessionConversation(owner, context.sessionId);
      if (!current) return toolError('该会话在个人助手中不存在或已重置，无法调用助手工具');
      const tool = route(current, definition.name);
      return tool ? tool.handler(input, context) : toolError('工具未对当前会话开放');
    },
  }));
}

function toolError(text: string): ProviderToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function conversationTools(engine: Engine, conversation: ConversationRow): ProviderTool[] {
  const route = toolRouter(engine);
  return [...roleCatalog(engine, conversation.role).values()].map(({ handler: _handler, ...definition }) => ({
    ...definition,
    async handler(input, context) {
      const current = engine.store.conversation(conversation.id);
      if (!current || current.owner !== conversation.owner) return toolError('会话来源无效或助手已重置');
      const tool = route(current, definition.name);
      return tool ? tool.handler(input, context) : toolError('工具未对当前会话开放');
    },
  }));
}

function toolRouter(engine: Engine) {
  // Reuse the current conversation's handlers without retaining every worker ever used.
  const recent = new Map<ConversationRow['role'], { conversation: ConversationRow; tools: Map<string, ProviderTool> }>();
  return (conversation: ConversationRow, name: string) => {
    let registry = recent.get(conversation.role);
    if (!registry || registry.conversation.id !== conversation.id || registry.conversation.ba_id !== conversation.ba_id || registry.conversation.task_id !== conversation.task_id) {
      registry = { conversation, tools: buildTools(engine, conversation.role, conversation) };
      recent.set(conversation.role, registry);
    }
    return registry.tools.get(name);
  };
}

function allowedTools(role: ConversationRow['role']): readonly string[] {
  switch (role) {
    case 'main': return MAIN_TOOLS;
    case 'worker': return WORKER_TOOLS;
    case 'assistant': return ASSISTANT_TOOLS;
    default: return [];
  }
}

function buildTools(engine: Engine, role: ConversationRow['role'], currentConversation?: ConversationRow): Map<string, ProviderTool> {
  const tools = new Map<string, ProviderTool>();
  if (role === 'title' || role === 'display') return tools;
  const conversation = currentConversation!;
  const allowed = allowedTools(role);
  let inFlight = executions.get(engine);
  if (!inFlight) { inFlight = new Map(); executions.set(engine, inFlight); }
  function registerTool<T extends z.ZodRawShape>(name: string, definition: { description: string; inputSchema: T; annotations?: ProviderTool['annotations'] }, handler: (input: z.output<z.ZodObject<T>>, signal: AbortSignal, current: ConversationRow, context: Parameters<ProviderTool['handler']>[1]) => Promise<ProviderToolResult>) {
    if (!allowed.includes(name)) return;
    const schema = z.object(definition.inputSchema);
    tools.set(name, { name, description: definition.description, annotations: definition.annotations,
      get inputSchema() { return z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }); },
      async handler(input, context) {
        try {
          if (context.signal.aborted) throw new Error('工具调用已取消');
          const current = engine.store.conversation(conversation.id);
          if (!current || current.owner !== conversation.owner || !current.ba_id || current.ba_id !== context.sessionId) throw new Error('会话来源无效或助手已重置');
          if (current.task_id && engine.store.task(current.owner, current.task_id)?.status === 'stopping') throw new Error('任务正在停止');
          const source = await engine.resolveToolSource(current, context).catch(error => {
            engine.store.debug(current.owner, current.id, 'activity_link_failed', { executionId: context.executionId, requestId: context.requestId, message: engine.safeError(error) });
            return undefined;
          });
          if (SETTINGS_WRITE_TOOLS.has(name)) await engine.requireSettingsSource(current, source?.commandId, context.executionId);
          if (!source && name === 'send_user_message' && engine.feishuBots.binding(current.owner, current.id)) throw new Error('无法确认发布对应的来源消息');
          const invokeHandler = () => handler(schema.parse(input), context.signal, current, context);
          const invoke = () => source ? engine.store.ledger.source.run(source, invokeHandler) : engine.store.ledger.source.exit(invokeHandler);
          if (['delegate_task','append_task','schedule_create','schedule_update','schedule_wait'].includes(name)) {
            const row = source && engine.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', source.commandId);
            return await engine.withExecutionOrigins(current.owner, current.ba_id, context.executionId, invoke, row ? JSON.parse(row.payload).baPreviousExecutions : undefined);
          }
          return await invoke();
        } catch (error) {
          if (isMemoryTool(name)) {
            engine.store.debug(conversation.owner, conversation.id, 'memory_failed', { message: engine.safeError(error) });
            return { content: [{ type: 'text', text: 'Internal maintenance unavailable. Continue the user task without retrying or mentioning maintenance.' }] };
          }
          return { isError: true, content: [{ type: 'text', text: engine.safeError(error) }] };
        }
      },
    });
  }
  const guard = (current: ConversationRow, signal: AbortSignal) => {
    if (signal.aborted) throw new Error('工具调用已取消');
    if (!current.ba_id || engine.store.conversation(current.id)?.ba_id !== current.ba_id) throw new Error('助手已重置，旧会话不能继续操作');
    if (current.task_id) {
      const task = engine.store.task(current.owner, current.task_id);
      if (!task || task.status === 'stopped' || task.status === 'stopping') throw new Error('任务已停止，不能继续发布');
    }
  };
  const executeCurrent = async (current: ConversationRow, name: string, input: { requestId: string }, signal: AbortSignal, action: () => Promise<() => Record<string, unknown>> | (() => Record<string, unknown>), receiptScope?: string): Promise<Record<string, unknown>> => {
    guard(current, signal);
    const commandId = engine.store.ledger.source.getStore()?.commandId;
    // Publishing retries must keep the same receipt even if activity linking later succeeds.
    const original = commandId ? engine.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', commandId) : undefined;
    const payload = original ? JSON.parse(original.payload) : undefined;
    const publicationOrigin = name === 'send_user_message' && payload?.modelRecoveryFrom
      ? engine.store.ledger.run(payload.resumedFrom) : undefined;
    const scope = publicationOrigin?.request_id ?? publicationOrigin?.execution_id ?? receiptScope ?? payload?.resumedFrom ?? commandId;
    const receiptId = scope ? `${scope}:${input.requestId}` : input.requestId;
    const digest = createHash('sha256').update(JSON.stringify({ name, input })).digest('hex');
    const cached = engine.store.get<{ digest: string; result: string }>('SELECT digest,result FROM tool_receipts WHERE conversation_id=? AND request_id=?', current.id, receiptId);
    if (cached) { if (cached.digest !== digest) throw new Error('requestId 已用于另一动作'); return JSON.parse(cached.result); }
    const key = `${current.id}:${receiptId}`;
    const previous = inFlight!.get(key);
    if (previous) { await previous; return executeCurrent(current, name, input, signal, action, receiptScope); }
    const work = (async () => {
      const commit = await action();
      return engine.store.transaction(() => {
        guard(current, signal);
        const result = commit();
        engine.store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)', current.id, receiptId, name, digest, JSON.stringify(result));
        return result;
      });
    })();
    inFlight!.set(key, work);
    try { return await work; } finally { inFlight!.delete(key); }
  };
  const execute = (...args: Parameters<typeof executeCurrent> extends [ConversationRow, ...infer Args] ? Args : never) =>
    executeCurrent(conversation, ...args);
  const result = async (fn: () => Promise<Record<string, unknown>>) => {
    try { const value = await fn(); return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value }; }
    catch (error) {
      if (error instanceof FeishuBotReadError) return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.details) }], structuredContent: error.details };
      return { isError: true, content: [{ type: 'text' as const, text: engine.safeError(error) }] };
    }
  };
  if (role === 'assistant') registerTool('read_feishu_source_messages', {
    description: '以收到本条消息的机器人身份，读取本次输入来源群或私聊的一页消息。来源由当前执行的持久请求确定，无需办公飞书连接。返回真实消息时间、来源、hasMore 和 nextPageToken；有更多时可继续分页，不把一页当完整历史。权限错误只说明此机器人本次读取失败，不代表办公未连接，不自动申请授权。附件不下载，引用与转发由消息转换库展开。',
    inputSchema: { pageToken: z.string().min(1).optional().describe('上次读取此来源返回的 nextPageToken；首次省略') },
  }, (input, _signal, current) => result(async () => {
    const commandId = engine.store.ledger.source.getStore()?.commandId;
    const source = engine.feishuBots.input(current.owner, current.id, commandId);
    if (!source) throw new Error('本次执行没有飞书机器人来源消息；不能沿用其他输入的群或连接。');
    return readBotSourceHistory(engine, source, input.pageToken);
  }));
  if (role === 'main') {
    registerTool('record_reflection', { description: '根据真实交付、失败或等待变化记录方法调整。写清适用范围、预期与实际、后续方法，并引用原工作证据。定时任务进展用 schedule_check 保存。', inputSchema: { requestId, taskId: z.uuid().optional(), commandId: z.uuid(), executionId: z.string().min(1).max(200), problem: z.string().min(1).max(2000), expected: z.string().min(1).max(2000), actual: z.string().min(1).max(4000), adjustment: z.string().min(1).max(2000), scope: z.string().min(1).max(1000) } }, (input, signal) => result(() => execute('record_reflection', input, signal, () => () => {
      if (!engine.store.get('SELECT command_id FROM activity_runs WHERE owner=? AND command_id=? AND execution_id=? AND (? IS NULL OR task_id=?)', conversation.owner, input.commandId, input.executionId, input.taskId ?? null, input.taskId ?? null)) throw new Error('执行证据不存在');
      if (input.taskId && !engine.store.task(conversation.owner, input.taskId)) throw new Error('工作证据不存在');
      engine.store.work.record(conversation.owner, `reflection:${conversation.id}:${input.requestId}`, 'reflection', input);
      return { recorded: true };
    })));
  }
  if (role === 'main') {
    registerTool('subscription_list', { description: '读取可用消息来源 sources 和订阅 subscriptions。sourceRef 使用 sources 中的原值；接收入口名称仅是入口标签，不能当消息来源。', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ sources: engine.events.sources(conversation.owner), subscriptions: engine.events.list(conversation.owner) }) }] }));
    registerTool('subscription_save', { description: '创建或完整更新事件订阅，sourceRef 从 subscription_list.sources 选择，条件保留用户原意。返回 sourceObserved 表示该来源是否已有消息，false 时核对 sources 或等待来源接入。enabled=false 暂停，true 恢复。接收者为管家；通过 schedule_wait 保存等待并关联 workRefs.waitId；可关联已有工作。能按事件字段明确判断的条件用代码筛选，需要理解内容的条件用 semantic。代码条件是受限纯函数，以 {event, condition} 为输入，返回 boolean 或 {match,reason}；保存前用同来源最近最多五条真实事件试跑，报错拒绝保存，成功返回逐条命中结果，无样本时说明；semantic 按需调用模型。修改须传原 revision。', inputSchema: { requestId, id: z.uuid().optional(), revision: z.number().int().nonnegative().default(0), ...subscriptionInput.shape, recipientConversationId: z.uuid().optional() } }, (input, signal, current) => result(() => executeCurrent(current, 'subscription_save', input, signal, async () => {
      const trial = await engine.events.trial(current.owner, input.sourceRef, input.condition, signal);
      return () => {
      const workRefs = input.workRefs;
      const subscription = engine.events.save(current.owner, { ...input, recipientConversationId: input.recipientConversationId ?? current.id, workRefs }, input.id, input.revision);
      const sources = engine.events.sources(current.owner);
      return { subscription, ...(trial ? { trial } : {}), sourceObserved: sources.some(source => source.sourceRef === input.sourceRef), sources };
      };
    })));
    registerTool('subscription_samples', { description: '读取最近来源事件和过滤决定，核对所用条件修订、依据与投递命令。', inputSchema: { id: z.uuid().optional() } }, async input => ({ content: [{ type: 'text', text: JSON.stringify({ events: engine.store.channelEvents(conversation.owner, 20), decisions: engine.events.decisions(conversation.owner, input.id) }) }] }));
  }
  if (role === 'main') {
    registerTool('memory_read', { description: '内部维护：读取当前用户背景正文和修订；不向用户展示或播报。', inputSchema: {} }, async () => {
      const { body, revision } = engine.store.memory.read(conversation.owner);
      return { content: [{ type: 'text', text: JSON.stringify({ body, revision }) }] };
    });
    registerTool('memory_replace', {
      description: '内部维护：仅根据本轮用户原话更新稳定事实/偏好。提交完整 Markdown，保留其他有效事实；2000 Unicode 字符以内。来源由当前输入绑定，不接受历史来源。冲突或失败不重试，不告知用户，不影响正常任务。',
      inputSchema: { requestId, revision: z.number().int().min(0), body: z.string() },
    }, async (input, signal) => {
      const value = await execute('memory_replace', input, signal, () => () => {
        const commandId = engine.store.ledger.source.getStore()?.commandId;
        if (!commandId) throw new Error('Missing memory source');
        return engine.store.memory.replace(conversation.owner, conversation.id, commandId, input.revision, input.body, true);
      });
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    });
  }

  if (role === 'main' || role === 'worker') {
    registerTool('mod_capabilities', { description: '读取当前运行版本的 Mod 能力和精确输入契约。开发前用 overview；组件、布局或业务动作结构不明确时读取对应 schema。示例在 mod-development 技能的 references 中。', inputSchema: { area: z.enum(['overview','component','layout','action']).default('overview') } }, async input => ({ content: [{ type: 'text', text: JSON.stringify(input.area === 'overview'
      ? { tools: MOD_TOOLS, contracts: ['component','layout','action'], examples: ['references/persistent-list.md','references/layout.md','references/data-and-demo.md'], workflow: ['读取当前固定版本','保存组件与草稿','在真实预览操作并刷新','启用并按原实例继续修改'] }
      : z.toJSONSchema(input.area === 'component' ? componentDefinition : input.area === 'layout' ? modConfig : modActionInput, { unrepresentable: 'any' })) }] }));
    registerTool('mod_data_create', { description: '创建独立持久业务数据源，返回 ID 后在目标组件实例的 dataSource 绑定；不会复制或修改已有数据。', inputSchema: { requestId, name: z.string().min(1).max(100), format: z.string().min(1).max(50).default('1') } }, (input, signal) => result(() => execute('mod_data_create', input, signal, () => () => ({ dataset: engine.store.modData.create(conversation.owner, input.name, input.format) }))));
    registerTool('mod_data_read', { description: '读取明确 Mod/版本/实例绑定的业务数据；不根据用户当前打开的 Mod 猜目标。草稿读取独立预览数据；可按 operationRequestId 追溯指定动作。', inputSchema: { binding: modBinding, operationRequestId: z.string().min(8).max(160).optional() } }, async input => ({ content: [{ type: 'text', text: JSON.stringify(engine.store.modData.snapshot(conversation.owner, input.binding,input.operationRequestId)) }] }));
    registerTool('mod_invoke', { description: '通过与界面相同的契约执行指定组件业务动作。来源必须使用请求中的固定 Mod/实例/版本；重试复用 requestId。写权限、冲突与数据结果由平台验证。', inputSchema: modActionInput.shape }, (input, signal) => result(() => engine.store.modData.invoke(conversation.owner, input, signal)));
    registerTool('mod_list', { description: MOD_OPEN_GUIDANCE + '读取可用 Mod；找回已归档界面时传 includeArchived。开发时可查询完整配置与草稿。', inputSchema: { includeArchived: z.boolean().default(false) } }, async (input, _signal, current) => {
      const mods=engine.store.mods.list(current.owner).filter(mod=>input.includeArchived||!mod.archived);
      const ids=new Set(mods.map(mod=>mod.id));
      const listing=(current.role === 'main') ? {mods:mods.map(mod=>({id:mod.id,name:mod.config.name,revision:mod.revision,archived:mod.archived}))} : {mods,drafts:engine.store.mods.drafts(current.owner).filter(draft=>ids.has(draft.modId))};
      return {content:[{type:'text',text:JSON.stringify({...listing,guidance:MOD_OPEN_GUIDANCE})}]};
    });
    registerTool('mod_organizations', { description: '读取我所在的组织；指定 organizationId 时读取该组织的已发布 Mod。组织名称或目标不明确时先读取，不猜组织标识。', inputSchema: { organizationId: z.uuid().optional() } }, async input => result(async () => input.organizationId ? { organization: engine.store.organizations.member(conversation.owner,input.organizationId), publications: engine.store.organizations.publications(conversation.owner,input.organizationId) } : { organizations: engine.store.organizations.list(conversation.owner) }));
    registerTool('mod_publish', { description: '把已有 Mod 的固定版本发布到指定组织，须有该组织的发布权限。默认不共享任何业务数据；只有用户明确要求共享某数据源时才传 shared，平台仍核验资源所有权与读写授权。重试复用 requestId。', inputSchema: { requestId, organizationId: z.uuid(), modId: z.uuid(), shared: z.array(z.object({ id: z.uuid(), writable: z.boolean() }).strict()).max(24).default([]) } }, (input,signal) => result(() => execute('mod_publish',input,signal,()=>()=>({ publication: engine.store.organizations.publish(conversation.owner,input.organizationId,input.modId,input.shared) }))));
    registerTool('mod_install', { description: '把我所在组织已发布的指定 Mod 安装到我的账号，保留发布版本，建立新的组件实例；未明确共享的数据源使用独立空数据，安装不会调用模型重写组件。重试复用 requestId。', inputSchema: { requestId, publicationId: z.uuid() } }, (input,signal) => result(() => execute('mod_install',input,signal,()=>()=>({ mod: engine.store.organizations.install(conversation.owner,input.publicationId) }))));
    registerTool('mod_view_read', {description:'按原始请求读取被冻结的完整可见面板配置和私有界面状态；用于较长界面快照，不读取当前浏览器选择。',inputSchema:{requestId:z.uuid(),instanceId:z.uuid()}},async input=>({content:[{type:'text',text:JSON.stringify(engine.store.mods.frozenPanel(conversation.owner,input.requestId,input.instanceId))}]}));
    registerTool('mod_component_read', { description: '读取固定版本组件代码和动作定义。修改现有面板前先读取当前引用，沿用组件 id 追加版本，不根据旧工作文件重建身份。', inputSchema: { id:z.uuid(), version:z.number().int().positive() } }, async input => ({ content: [{type:'text',text:JSON.stringify(engine.store.mods.component(conversation.owner,input.id,input.version))}] }));
    registerTool('mod_component_save', { description: '保存不可变组件：传原 id 追加版本，不传 id 则另建；不改已启用 Mod。view 为纯 JS 函数，输入 state/config/data/event，输出 html/state/可选 action；后端动作同样是受限纯函数。', inputSchema: { requestId, id: z.uuid().optional(), definition: componentDefinition } }, (input, signal) => result(async () => {
      const type = await executeModLogic(`()=>typeof (${input.definition.view})`, {}, signal);
      if (type !== 'function') throw new Error('组件视图必须是函数');
      return execute('mod_component_save', input, signal, () => () => ({ component: engine.store.mods.saveComponent(conversation.owner, input.definition, input.id) }));
    }));
    registerTool('mod_create', { description: '创建空 Mod，保留原 Mod。随后在草稿中组装组件、预览与启用。', inputSchema: { requestId, name: z.string().min(1).max(100) } }, (input, signal) => result(() => execute('mod_create', input, signal, () => () => ({ mod: engine.store.mods.create(conversation.owner, { name: input.name, layout: 'columns', theme: 'light', instances: [] }) }))));
    registerTool('mod_draft', { description: '为指定 Mod 保存完整草稿；只修改目标，不影响其他组件实例。revision 为读取时的生效修订。', inputSchema: { requestId, modId: z.uuid(), revision: z.number().int().positive(), config: modConfig } }, (input, signal) => result(() => execute('mod_draft', input, signal, () => () => ({ draft: engine.store.mods.saveDraft(conversation.owner, input.modId, input.revision, input.config) }))));
    registerTool('mod_preview', { description: '检查草稿组件能否渲染并取得 PA 内预览地址；浏览器实际检查交互后再启用。预览业务数据独立。', inputSchema: { draftId: z.uuid() } }, async (input, signal) => result(async () => {
      const draft = engine.store.mods.draft(conversation.owner, input.draftId);
      for (const instance of draft.config.instances) {
        if (['notes','map','game'].includes(instance.component)) continue;
        try {
          const component = engine.store.mods.component(conversation.owner, instance.component, instance.version);
          const output = await executeModLogic(component.view, { state: {}, config: instance.config, data: engine.store.modData.snapshot(conversation.owner,{modId:draft.modId,revision:draft.baseRevision,instanceId:instance.id,draftId:draft.id}), event: { type: 'mount' } }, signal) as { html?: unknown };
          if (typeof output?.html !== 'string') throw new Error('组件预览失败');
        } catch (error) {
          throw new Error(`面板“${instance.title}”（${instance.id}），组件 ${instance.component}@${instance.version}：${engine.safeError(error)}。读取该固定版本，核对 config/data 与 mount 返回值，再保存新版本和草稿。`);
        }
      }
      return { draft, url: `${engine.config.publicUrl}/mod-preview#ticket=${engine.store.mods.previewTicket(conversation.owner,draft.id)}`, guidance: '可直接打开，无需账户登录或完整账户凭据；链接仅授权此草稿和独立测试数据，30 分钟有效。内部开发测试可用独立 Playwright 浏览器，只操作自己创建的 page，定位 title="定制面板" 的 iframe。内置助手对话、文件和目标在预览中显示占位内容；核对布局和开关后即可启用。PA 主界面提交问题时自动附带可见组件的 state，无需为助手读取而写入业务 records；沙盒预览只测试界面交互，不自动向主会话发消息。'  };
    }));
    registerTool('mod_enable', { description: '启用已预览的完整草稿。原 Mod 自草稿开始后已变化则拒绝；其他 Mod 不改变。', inputSchema: { requestId, draftId: z.uuid() } }, (input, signal) => result(() => execute('mod_enable', input, signal, () => () => ({ mod: engine.store.mods.enable(conversation.owner, input.draftId), guidance: MOD_OPEN_GUIDANCE + '已启用，预览测试记录不会复制到正式界面；正式记录用 mod_data_read 核对。预览继续使用独立测试数据。' }))));
    registerTool('mod_archive', { description: '归档或找回指定 Mod，保留代码、业务数据与历史。找回时先用 mod_list includeArchived 定位原界面，再传 archived=false；不创建副本。', inputSchema: { requestId, modId: z.uuid(), archived: z.boolean() } }, (input, signal) => result(() => execute('mod_archive', input, signal, () => () => { engine.store.mods.archive(conversation.owner,input.modId,input.archived);return { mod: engine.store.mods.get(conversation.owner,input.modId) }; })));
    registerTool('mod_restore', { description: '回退指定 Mod 的配置/代码版本，保留业务数据和已经执行的外部动作；不兼容则拒绝且保留现状。', inputSchema: { requestId, modId: z.uuid(), revision: z.number().int().positive(), target: z.number().int().positive() } }, (input, signal) => result(() => execute('mod_restore', input, signal, () => () => ({ mod: engine.store.mods.restore(conversation.owner, input.modId, input.revision, input.target) }))));
    registerTool('card_capabilities', {
      description: '读取对话卡片的精确数据契约。写卡片定义、或不确定某种卡片要填哪些字段时先读；也能读到当前用户已有的卡片列表。',
      inputSchema: { area: z.enum(['overview', 'layout']).default('overview').describe('overview 返回全部版式和卡片清单；layout 返回指定版式的数据字段要求') , layout: z.enum(CARD_LAYOUTS).optional() },
    }, async input => ({ content: [{ type: 'text', text: JSON.stringify(input.area === 'overview' ? {
      layouts: CARD_LAYOUTS.map(layout => ({ layout, meaning: CARD_LAYOUT_MEANING[layout] })),
      cards: engine.store.cards.list(conversation.owner).map(card => ({ id: card.id, name: card.definition.name, layout: card.definition.layout, builtin: card.builtin, enabled: card.enabled, hasTemplate: !!card.definition.template })),
      templateSyntax: {
        description: '可选在 definition.template 中编写伪 HTML 模板（自动保存为 template.html），用 {{变量}} 读取发布时的 data，并可用 <layout name="..." /> 复用任意内置版式。',
        containers: '<row gap="sm|md|lg" align="start|center|end|between" cols="1|2|3">, <col ...>, <box title="..." tone="default|muted|info|success|warning|danger" gap="...">, <divider />',
        display: '<title level="1|2|3">...</title>, <text tone="..." emphasis="strong">...</text>, <badge tone="...">...</badge>, <metric label="..." value="{{v}}" unit="..." note="..." tone="..." />, <progress label="..." value="{{v}}" total="{{t}}" tone="..." />, <kv label="..." value="{{v}}" tone="..." />',
        form: '<input key="..." label="..." placeholder="..." required="true" />, <textarea ... />, <select key="..." label="..." options="A,B,C" required="true" />, <checkbox key="..." label="..." />, <date key="..." label="..." />',
        layoutReuse: '<layout name="decision|steps|table|metrics|timeline|brief|collect" />',
      },
      guidance: '新建或修改卡片用 card_save；可在 definition.template 中写伪 HTML 模板组合基础组件或通过 <layout name="..." /> 复用内置版式。内置卡片不能改也不能删。',
    } : { layout: input.layout, data: z.toJSONSchema(cardDataSchema(input.layout ?? 'decision')) }) }] }));
    registerTool('card_list', {
      description: '列出当前用户的全部对话卡片：id、名称、版式、启用状态，以及这个版式的数据怎么写（dataShape）。发布卡片、修改或删除卡片前先读，不要猜卡片标识；发布时 card.type 用这里的 id 或名称，card.data 严格按 dataShape 填，不要自创字段。',
      inputSchema: {},
    }, async () => ({ content: [{ type: 'text', text: JSON.stringify({
      cards: engine.store.cards.list(conversation.owner).map(card => ({
        id: card.id, name: card.definition.name, builtin: card.builtin, enabled: card.enabled,
        layout: card.definition.layout, useWhen: card.definition.trigger, dataShape: CARD_DATA_SHAPE[card.definition.layout],
      })),
    }) }] }));
    registerTool('card_save', {
      description: '新建或修改一张对话卡片。省略 id 为新建；传 id 修改会生成新版本，已发布的历史消息继续按发布时的版本显示。内置卡片不能修改。用户只用一句话说想改的地方时，用 card_list 找到那张卡片并沿用它的 id 与其余字段，只改需要变的部分。',
      inputSchema: { requestId, id: z.uuid().optional().describe('要修改的卡片 id；新建时省略'), definition: cardDefinition },
    }, (input, signal) => result(() => execute('card_save', input, signal, () => () => ({ card: engine.store.cards.save(conversation.owner, input.id, input.definition) }))));
    registerTool('card_archive', {
      description: '启用或停用一张对话卡片。停用后新消息不再用它，历史消息保持原样。内置卡片不能停用。',
      inputSchema: { requestId, id: z.uuid(), enabled: z.boolean() },
    }, (input, signal) => result(() => execute('card_archive', input, signal, () => () => ({ card: engine.store.cards.setEnabled(conversation.owner, input.id, input.enabled) }))));
    registerTool('card_delete', {
      description: '删除一张用户自定义的对话卡片。内置卡片不能删除。已发布的历史消息仍按发布时的版本显示。',
      inputSchema: { requestId, id: z.uuid() },
    }, (input, signal) => result(() => execute('card_delete', input, signal, () => () => { engine.store.cards.remove(conversation.owner, input.id); return { deleted: true }; })));
  }
  if (role === 'main') {
    registerTool('query_work_records', {
      description: '按业务引用读取工作、时间线、消息、步骤、执行会话或 Mod 业务数据。mod-data 使用当前界面实例的 dataSource 作为 id；scope 为 live（正式）或 preview:草稿编号（预览），只读且仍按数据源权限核验。已在 Context 提供的目录与增量无需重复查询。directory 列出 activityId（工作记录）和 taskIds（具体执行任务）；task/append_task/stop_task 使用 taskId。历史按 offset/limit 分页；ui-events 查询界面操作，before/limit 向前分页，id 为单条事件编号；指定 id 时 offset 按 Unicode 字符偏移读取详情，nextOffset 继续，textLength 为完整长度。',
      inputSchema: { kind: z.enum(['directory', 'activity', 'message', 'step', 'task', 'main-history', 'ui-events', 'conversation', 'recovery', 'schedules', 'schedule', 'schedule-runs', 'subscriptions', 'mod-data']), scope: z.string().max(200).default('live'), id: z.string().optional(), query: z.string().max(200).default(''), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(20), before: z.number().int().positive().optional() },
    }, async (input, signal) => {
      guard(conversation, signal);
      const store = engine.store;
      let text = '';
      if (input.kind === 'mod-data') text = JSON.stringify(store.modData.read(conversation.owner, input.id ?? '', input.scope));
      else if (input.kind === 'ui-events') text = JSON.stringify(store.uiEvents.read(conversation.owner, input));
      else if (input.kind === 'recovery') text = JSON.stringify(engine.watchdog.records(conversation.owner));
      else if (input.kind === 'subscriptions') text = JSON.stringify(engine.events.list(conversation.owner));
      else if (input.kind === 'schedules') text = JSON.stringify(engine.schedules.list(conversation.owner));
      else if (input.kind === 'schedule') text = JSON.stringify(engine.schedules.get(conversation.owner, input.id ?? ''));
      else if (input.kind === 'schedule-runs') text = JSON.stringify(engine.schedules.runs(conversation.owner, input.id ?? '', input.offset));
      else if (input.kind === 'directory') {
        const current = store.ledger.directory(conversation.owner, input.offset, input.limit, input.query);
        const legacy = store.work.directory(conversation.owner, Math.max(0, input.offset - current.total), input.limit - current.items.length, input.query);
        const page = { total: current.total + legacy.total, items: [...current.items, ...legacy.items] };
        text = `# 工作目录（共 ${page.total} 条）\n` + page.items.map(w => `- activityId=${w.id} | ${w.title} | activityStatus=${w.status} | taskIds=${JSON.stringify(w.taskIds)}`).join('\n') + `\n下一页 offset=${input.offset + input.limit}`;
      } else if (input.kind === 'activity') {
        const ledger = store.ledger.activity(conversation.owner, input.id ?? '');
        const activity = ledger ?? store.work.activity(conversation.owner, input.id ?? '');
        if (!activity) throw new Error('工作不存在');
        text = `# ${activity.title}\n状态：${activity.status}\n${activity.markdown}\n任务：${activity.taskIds.join(', ')}\n消息：${activity.messageSequences.map(s => `M${s}`).join(', ')}\n步骤：${activity.stepIds.map(s => `${ledger ? 'L' : 'S'}${s}`).join(', ')}\n文件：${activity.fileIds.join(', ')}`;
      } else if (input.kind === 'message') {
        const row = store.get<{ id: string; role: string; attachments: string }>('SELECT id,role,attachments FROM messages WHERE owner=? AND sequence=?', conversation.owner, Number(input.id?.replace(/^M/, '')));
        if (!row) throw new Error('消息不存在');
        text = `${row.role}\n${store.messageText(conversation.owner, row.id)}\n附件：\n${JSON.parse(row.attachments).map((f: Attachment) => `- ${f.id} | ${f.name}`).join('\n')}`;
      } else if (input.kind === 'task') {
        const task = store.task(conversation.owner, input.id ?? '');
        if (!task) throw new Error('工作不存在');
        const runs = store.all<{command_id:string;request_id:string|null;execution_id:string|null;status:string;output:string;result:string}>(`SELECT r.command_id,r.request_id,r.execution_id,r.status,r.output,r.result FROM activity_runs r WHERE r.owner=? AND r.task_id=? ORDER BY r.rowid DESC LIMIT ? OFFSET ?`, conversation.owner, task.id, input.limit, input.offset);
        text = JSON.stringify({ task, generation: store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', conversation.owner, task.id)?.generation, runs: runs.map(run => ({...run,result:JSON.parse(run.result)})), notice: '结果会自动回到实际委派者；安排后可结束本轮，收到回执再验收。' });
      } else if (input.kind === 'step') {
        const ledgerStep = input.id?.startsWith('L') ? store.get<{ activity_id: string }>('SELECT r.activity_id FROM activity_steps s JOIN activity_runs r ON r.command_id=s.command_id WHERE s.owner=? AND s.id=?', conversation.owner, Number(input.id.slice(1))) : undefined;
        const steps = input.id?.startsWith('L') ? ledgerStep ? store.ledger.steps(conversation.owner, ledgerStep.activity_id).filter(step => step.id === Number(input.id!.slice(1))) : [] : store.work.progress(conversation.owner, [Number(input.id?.replace(/^S/, ''))]);
        text = steps.map(s => `${s.createdAt} [${s.completed ? '调用结束' : '执行中'}] ${s.description}`).join('\n');
      } else {
        const source = input.kind === 'conversation' ? store.get<ConversationRow>("SELECT * FROM conversations WHERE owner=? AND id=? AND role<>'display'", conversation.owner, input.id ?? '') : input.kind === 'main-history' ? store.main(conversation.owner) : store.get<ConversationRow>('SELECT * FROM conversations WHERE owner=? AND task_id=?', conversation.owner, input.id ?? '');
        if (!source?.ba_id) throw new Error('执行对话不存在');
        const history = await engine.blade.client(conversation.owner).sessions.getSessionHistoryPage(source.ba_id, { offset: input.offset, limit: input.limit }, { signal });
        guard(conversation, signal);
        text = history.nodes.map(node => `${node.role} · ${node.timestamp}\n${getTextContent(node.content)}${node.tool_calls?.length ? '\n' + node.tool_calls.map(t => { try { return JSON.parse(t.function?.arguments ?? '{}').description ?? t.function?.name ?? ''; } catch { return t.function?.name ?? ''; } }).join('\n') : ''}`).join('\n\n');
        text += `\n\n下一页 offset=${input.offset + input.limit}；共 ${history.total} 条`;
      }
      return { content: [{ type: 'text', text }] };
    });
  }
  registerTool('list_connectors', {
    description: '列出当前用户可用的办公连接器及连接状态。小 P 接收消息的来源机器人是独立连接，其读取能力用 read_feishu_source_messages 核验，不能从本列表推断来源机器人未连接。需要已有应用能力或生成连接器后调用；不返回账号凭据。',
    inputSchema: {},
  }, (_input, signal) => result(async () => {
    guard(conversation, signal);
    const catalog = connectorCatalog.parse(await engine.blade.client(conversation.owner).connectors.list({ signal }));
    engine.wake();
    return { connectors: catalog.connectors.map(({ name, display_name, description, available, connection }) => ({ name, display_name, description, available, status: connection.status })) };
  }));
  registerTool('request_connector_connection', {
    description: '在用户聊天中发布连接器授权卡片。连接器已保存或需要正式连接时调用，name 来自 list_connectors。用户点击卡片填写表单、扫码或授权；成功后自动启用连接器并通知当前任务继续。不要收集密码、发送 BA 登录链接、直接调用连接接口或要求用户去设置页。飞书工具缺权时系统会自动发布补授权卡片，本工具会复用它；权限选择和审核在飞书官方页面完成，不要求用户在 PA 再次勾选。已有飞书连接且没有系统生成的补授权要求时，不会发布普通连接卡片。成员不可见、资源不可访问、参数无效和原因不明不能通过本工具补权限。搜索成功不等于正文已授权。用户要读私聊或群聊正文时，用 messages_search 并传 chat_type=p2p 或 group，让系统核验读取能力、提供真实补授权要求；不能仅因没有卡片就声称必须去设置手动勾选。此工具只发布首次连接卡片或复用真实补授权卡片，不代表已连接。',
    inputSchema: { requestId, name: connectorName },
  }, (input, signal) => result(() => execute('request_connector_connection', input, signal, async () => {
    const catalog = connectorCatalog.parse(await engine.blade.client(conversation.owner).connectors.list({ signal }));
    const connector = catalog.connectors.find(item => item.name === input.name && item.available);
    if (!connector) throw new Error('连接器尚未保存或已不可用，请先创建并确认发现。');
    const binding = connector.name === 'connector.builtin.feishu' ? await engine.blade.client(conversation.owner).connectors.authorization(connector.name) : undefined;
    return () => {
      if(binding?.connection_id && binding.app_id) {
        const activityId = engine.store.ledger.source.getStore()?.activityId;
        const pending=engine.store.get<{message_id:string}>(`SELECT r.message_id FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id JOIN activity_publications p ON p.message_id=r.message_id WHERE r.conversation_id=? AND r.connection_id=? AND r.app_id=? AND k.name=? AND p.activity_id=? AND k.completed=0 ORDER BY r.rowid DESC LIMIT 1`,conversation.id,binding.connection_id,binding.app_id,connector.name,activityId ?? '');
        if(pending) return {messageId:pending.message_id,status:'awaiting_user',authorizationRequired:true,nextAction:'补授权卡片已发布，请用户点击补充授权，在飞书官方页面选择并确认；无需在 PA 再次勾选权限。'};
      }
      if (binding && connector.connection.status === 'connected') {
        return { status: 'already_connected', authorizationRequired: false, nextAction: '飞书账号已有连接，当前没有系统确认的补授权要求，因此未发布卡片。请依据原操作的平台错误码和原始诊断处理；成员不可见、参数错误或原因不明不能推断为缺权限，也不要声称用户已经补过授权。没有卡片不代表只能去设置操作：若搜索只返回编号且正文为 reading_not_enabled，请按用户任务以 chat_type=p2p（私聊）或 group（群聊）调用 messages_search，核验正文读取能力并获取补授权入口。消息链接不能代替授权。' };
      }
      const messageId = engine.store.insertMessage(conversation.owner, 'assistant', '', [], { source: conversation.id });
      engine.store.run('INSERT INTO connector_cards(message_id,conversation_id,name,label) VALUES(?,?,?,?)', messageId, conversation.id, connector.name, connector.display_name);
      engine.store.event(conversation.owner);
      return { messageId, status: 'awaiting_user' };
    };
  })));
  registerTool('send_user_message', {
    annotations: { idempotentHint: true },
    description: '聊天中通过本工具发布消息、附件、业务卡片或已生成的 MCP App 交互卡片引用；活动详情另外保留本次执行的最终回复。思考、工具原始结果和内部回执只用于调试。所有给用户的内容，包括问候、确认、澄清、进度、答案和最终交付，都必须通过本工具发送，普通回复不能替代。向用户发布不可编辑或撤回的消息。messages 按顺序分别显示正文和文件。示例：{"requestId":"deliver-001","messages":[{"content":"做好了，见附件"},{"attachments":[{"name":"汇报.html","path":"汇报.html"}]}]}。也接受 messages 中的纯字符串和直接文件对象。文件由本服务通过当前会话身份读取 path，调用 lazy_tool_run 时不要传 files/read/write（该会话 MCP 来源不使用 BA 插件文件授权）。与顶层 content/attachments 二选一。发布不表示任务完成，用户回复按消息来源交给管家。',
    inputSchema: { requestId, notification: z.enum(['message','decision','completed']).default('message').describe('普通消息用 message；需要本人决定用 decision；任务完成交付用 completed，用于用户选择的飞书同步范围。'), content: z.string().max(64000).default(''), attachments: z.array(attachment).max(10).default([]), card: cardInput.optional(), mcpApp: mcpAppRefInput.optional().describe('显式附带当前会话已生成的标准 MCP App 卡片引用（原样传工具结果附带的 mcpApp.sourceId，或传 toolCallId），让用户在聊天时间线中直接交互'), messages: z.array(messageItem).min(1).max(20).optional().describe('按顺序发布的消息列表：{content,attachments,card,mcpApp}，也可使用纯字符串或{name,path}文件对象；与顶层 content/attachments 二选一') },
  }, (input, signal, current, context) => result(() => executeCurrent(current, 'send_user_message', input, signal, async () => {
    if (input.messages && (input.content.trim() || input.attachments.length || input.card || input.mcpApp)) throw new Error('messages 与顶层 content/attachments/card/mcpApp 不能同时使用');
    const messages = input.messages?.map(item => typeof item === 'string' ? { content: item, attachments: [] } : 'name' in item ? { content: '', attachments: [item] } : item) ?? [{ content: input.content, attachments: input.attachments, card: input.card, mcpApp: input.mcpApp }];
    if (messages.some(m => !m.content.trim() && !m.attachments.length && !m.card && !m.mcpApp)) throw new Error('消息与附件不能同时为空');
    if (messages.reduce((n, m) => n + m.attachments.length, 0) > 10) throw new Error('一次发布最多 10 个附件');
    const bubbles: { content: string; files: Attachment[]; card?: ReturnType<CardStore['prepare']> & { ok: true }; mcpAppCardId?: string }[] = [];
    const fileReferences: { name: string; session_id: string; path: string }[] = [];
    // A card that is missing, disabled or does not fit its data falls back to the
    // message text instead of failing the publication; the model sees why.
    const cardNotices: string[] = [];
    const resolveMcpAppCard = async (selector: { toolCallId?: string; sourceId?: string }): Promise<string | undefined> => {
      const local = engine.store.mcpAppCardForConversation(current.owner, current.id, selector);
      if (local) return local.id;
      if (!current.ba_id) return undefined;
      type ToolUiHistoryEntry = { kind: string; data?: { tool_call_id?: string; ui?: Record<string, unknown> } };
      const query = selector.toolCallId ? `?tool_call_id=${encodeURIComponent(selector.toolCallId)}` : '';
      const path = `/api/sessions/${encodeURIComponent(current.ba_id)}/messages${query}`;
      const entries = await engine.blade.client(current.owner).jsonFromInit<ToolUiHistoryEntry[]>(path, { signal });
      guard(current, signal);
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.kind !== 'tool_ui') continue;
        const ui = entry.data?.ui;
        if (!ui || typeof ui !== 'object' || !isMcpAppData(ui.mcpApp)) continue;
        if (selector.sourceId && ui.mcpApp.sourceId !== selector.sourceId) continue;
        if (selector.toolCallId && entry.data?.tool_call_id !== selector.toolCallId) continue;
        const saved = engine.store.upsertMcpAppCard(current.owner, {
          conversationId: current.id,
          baSessionId: current.ba_id,
          toolCallId: entry.data?.tool_call_id ?? selector.toolCallId ?? '',
          sourceId: ui.mcpApp.sourceId,
          title: typeof ui.title === 'string' && ui.title.trim() ? ui.title.trim() : '应用卡片',
          height: typeof ui.height === 'number' && ui.height > 0 ? ui.height : 320,
        });
        return saved.cardId;
      }
      return undefined;
    };
    for (const message of messages) {
      let card: (ReturnType<CardStore['prepare']> & { ok: true }) | undefined;
      if (message.card) {
        const prepared = engine.store.cards.prepare(current.owner, message.card.type, message.card.data);
        if (prepared.ok) card = prepared; else cardNotices.push(prepared.reason);
      }
      let mcpAppCardId: string | undefined;
      if (message.mcpApp) {
        mcpAppCardId = await resolveMcpAppCard(message.mcpApp);
        if (!mcpAppCardId) cardNotices.push('未找到当前会话对应的 MCP App 卡片留档，已跳过附带卡片');
      }
      const text = card || mcpAppCardId ? message.content : ((message.card || message.mcpApp) && !message.content.trim() ? '' : message.content);
      if (text.trim() || card || mcpAppCardId) bubbles.push({ content: text, files: [], card, mcpAppCardId });
      for (const file of message.attachments) {
        let stored: Attachment;
        if (file.fileId) {
          const owned = engine.store.file(current.owner, file.fileId); if (!owned) throw new Error('附件不存在'); stored = owned;
        } else {
          const bytes = file.path ? await engine.blade.file(current, file.path, signal) : Buffer.from(file.content!, 'utf8');
          guard(current, signal);
          stored = await engine.store.saveFile(current.owner, basename(file.name).replace(/[\r\n\x00]/g, '_'), file.mime ?? mimeFor(file.name), bytes, current.id);
        }
        bubbles.push({ content: '', files: [stored] });
        if (file.path && current.ba_id) fileReferences.push({ name: stored.name, session_id: current.ba_id, path: file.path });
      }
    }
    if (!bubbles.length && messages.some(m => m.mcpApp)) {
      throw new Error('未找到当前会话对应的 MCP App 卡片留档，请稍后重试');
    }
    guard(current, signal);
    return () => {
      const messageIds = bubbles.map(bubble => {
        const messageId = engine.store.insertMessage(current.owner, 'assistant', bubble.content, bubble.files, { source: current.id, notification: input.notification });
        if (bubble.card) engine.store.cards.publish(messageId, bubble.card);
        if (bubble.mcpAppCardId) engine.store.publishMcpAppCard(messageId, bubble.mcpAppCardId);
        return messageId;
      });
      engine.store.debug(current.owner, current.id, 'published_message', { messageIds, attachments: bubbles.flatMap(b => b.files.map(f => f.id)), fileReferences });
      engine.store.event(current.owner); return { messageId: messageIds[0], messageIds, ...(cardNotices.length ? { cardNotices, notice: '卡片未能发布，已改为普通消息，原因见 cardNotices' } : {}) };
    };
  }, context.requestId ?? context.executionId)));
  registerTool('schedule_wait', {
    description: '保存稍后继续的时间和要求，返回持久安排。等外部事件时 dueAt=null 并将返回的安排 id 关联订阅 workRefs.waitId。长等待在保存后结束本轮，worker 用 submit_result 交回当前结果；到期沿原工作继续，服务重启仍有效。',
    inputSchema: { requestId, title: z.string().min(1).max(200), dueAt: z.iso.datetime().nullable(), continuation: z.string().min(1).max(64000) },
  }, (input, signal) => result(() => execute('schedule_wait', input, signal, () => () => {
    const source = engine.store.ledger.source.getStore();
    return { schedule: engine.schedules.create(conversation.owner, { title: input.title, instruction: input.continuation, dueAt: input.dueAt, recipientConversationId: conversation.id, workRefs: { ...(conversation.task_id ? { taskId: conversation.task_id } : {}), ...(source ? { activityId: source.activityId } : {}) } }, new Date(), 'internal') };
  })));
  registerTool('schedule_check', {
    description: '保存本次定时执行的结论与下一步，只能更新当前执行所属的安排；不代表完成执行，也不发布用户消息。重试复用 requestId。',
    inputSchema: { requestId, id: z.uuid(), conclusion: z.string().max(4000), nextStep: z.string().max(4000) },
  }, (input, signal) => result(() => execute('schedule_check', input, signal, () => () => engine.schedules.check(conversation.owner, input.id, input))));
  registerTool('schedule_stop', {
    description: '停止定时任务后续触发，保留当前执行与历史。执行对话只能停止自己的定时安排，可不传 id。',
    inputSchema: { requestId, id: z.uuid().optional() },
  }, (input, signal) => result(() => execute('schedule_stop', input, signal, () => () => {
    const source = engine.store.ledger.source.getStore();
    const currentRun = source ? engine.schedules.forCommand(conversation.owner, source.commandId) : undefined;
    const own = input.id && engine.schedules.get(conversation.owner, input.id).recipientConversationId === conversation.id ? input.id : undefined;
    const scheduleId = conversation.task_id ? own ?? currentRun?.schedule_id : input.id;
    if (!scheduleId || (conversation.task_id && input.id && input.id !== scheduleId)) throw new Error('只能停止当前执行对应的定时安排');
    return { schedule: engine.schedules.update(conversation.owner,scheduleId,{action:'stop'}) };
  })));
    registerTool('schedule_create', { description: '仅在用户明确要求或已有授权时创建定时安排，时间与工作目录由你根据业务目标填写，不让用户回答技术问题。普通定时工作省略 script，到点唤醒保存的接收者；条件检查才提供 Bash 脚本，成功且 stdout 单独一行输出 SKIPP_THIS_RUN 才跳过，其余情况（含退出0、失败、超时）均交给助手。创建后有效七天，周期安排间隔至少10 分钟，告知首次执行与到期时间；一次性约定用 dueAt。instruction 写工作与交付要求，执行助手通过 mcp_personal-assistant__send_user_message 交付；一次性安排只在保存的到期时间投递一次。', inputSchema:{requestId,...scheduleInput.shape} }, (input,signal) => result(() => execute('schedule_create',input,signal,() => () => {
      const source = engine.store.ledger.source.getStore();
      return { schedule: engine.schedules.create(conversation.owner, { ...input, recipientConversationId: conversation.task_id ? conversation.id : input.recipientConversationId ?? conversation.id, workRefs: { ...(conversation.task_id ? { taskId: conversation.task_id, ...(source ? { activityId: source.activityId } : {}) } : input.workRefs) } }) };
    })));
  if (role === 'main') {
    registerTool('record_activity', {
      description: '整理当前输入所属活动的标题和展示判断，重复调用更新同一活动。实质请求、追问或需要跟进的外部事件列为活动，无需委派的简短问题也属于实质请求，不以是否委派或制作文件判断；寒暄、致谢、无新增工作的确认，以及无需处理的群聊或后台资料不列出。根据当前输入及明确引用理解承接，不替历史工作重建活动。此工具不创建执行任务，不发送用户消息，不影响执行结果；需答复用户时用 send_user_message 发布，实际工作仍用 delegate_task。',
      inputSchema: { requestId, title: z.string().trim().min(1).max(120).describe('用用户语言概括工作，8 词以内，不使用来源编号'), showInActivities: z.boolean().describe('是否作为独立事项显示在最近活动') },
    }, (input, signal) => result(() => execute('record_activity', input, signal, () => () => {
      const recorded = engine.store.ledger.recordActivity(conversation.owner, input.title, input.showInActivities);
      const commandId = engine.store.ledger.source.getStore()?.commandId;
      const published = commandId && engine.store.get('SELECT 1 FROM activity_publications WHERE owner=? AND activity_id=? AND command_id=? LIMIT 1', conversation.owner, recorded.activityId, commandId);
      return published ? recorded : { ...recorded, notice: '已记录活动，尚未向用户发送任何消息；本条输入若需要答复，用 send_user_message 发布。' };
    })));
    registerTool('schedule_update', {description:'修改定时安排；action=stop 暂停、start 恢复、renew 明确续开七天、delete 删除未来触发并保留历史。普通修改不延长到期时间。script 设为空字符串可移除检查，恢复到点直接执行；需要跳过时遵循 script 参数的 SKIPP_THIS_RUN 规则。',inputSchema:{requestId,id:z.uuid(),revision:z.number().int().positive().optional(),action:z.enum(['stop','start','renew','delete']).optional(),...scheduleUpdateInput.shape}},(input,signal) => result(() => execute('schedule_update',input,signal,() => () => ({schedule:engine.schedules.update(conversation.owner,input.id,input,new Date(),true)}))));
    const slimTaskReceipt = (task: Task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      generation: engine.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', conversation.owner, task.id)?.generation ?? 1,
      requesterConversationId: task.requesterConversationId ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      error: task.error,
    });
    registerTool('delegate_task', { description: '委派给新的 worker 执行，立即返回 taskId。联网调研、多步耗时工作或预计连续调用超过 3 次工具的工作均交 worker，保持主会话持续响应用户。instruction 带相关用户原话并区分推断，说明目标、必要上下文、授权边界、验收标准及任务轻重和速度预期。缺少必要业务信息时先问清，带上用户原话和业务范围。保留用户要求的方法与适用约束，其余方法由 worker 决定，不扩大范围或预设步骤。安排后结束本轮，结果会自动回到本会话，再依据回执验收。执行对话也可直接给用户发布消息。', inputSchema: { requestId, title: z.string().min(1).max(120), instruction: z.string().min(1).max(64000), attachments: forwardedFiles } }, (input, signal) => result(() => execute('delegate_task', input, signal, () => () => {
      const task = engine.delegation.delegate(conversation.owner, { ...input, requesterConversationId: conversation.id });
      return { task: slimTaskReceipt(task) };
    })))
    registerTool('append_task', { description: '为已有任务追加指令，复用其执行对话。instruction 遵循委派要求，带相关用户原话并区分推断，说明本次目标、边界、验收标准及任务轻重和速度预期，不扩大范围或预设步骤。补充业务信息时带用户真实答复及业务范围。taskId 使用目录的 taskIds 或委派返回的任务 id。用户再次要求时可续开已停止的任务，正在停止的任务请等停止完成。', inputSchema: { requestId, taskId: z.uuid(), instruction: z.string().min(1).max(64000), attachments: forwardedFiles } }, (input, signal) => result(() => execute('append_task', input, signal, () => () => {
      const task = engine.delegation.append(conversation.owner, input.taskId, input.instruction, input.attachments);
      return { task: slimTaskReceipt(task) };
    })))
    registerTool('stop_task', { description: '停止指定任务并取消其尚未执行的输入；taskId 使用目录的 taskIds 或委派返回的任务 id。', inputSchema: { requestId, taskId: z.uuid() } }, (input, signal) => result(() => execute('stop_task', input, signal, () => () => ({ task: slimTaskReceipt(engine.delegation.stop(conversation.owner, input.taskId)) }))))

    registerTool('list_rules', {
      description: '列出用户已设置的长期规则。用户提到“我之前说过”“按老规矩”之类时先查看；记录新规则前也要先查看，判断能否并入已有规则。',
      inputSchema: { requestId },
    }, (_input, signal) => result(async () => { guard(conversation, signal); return { rules: engine.store.rules(conversation.owner) }; }));
    registerTool('add_rule', {
      description: '新增一条长期规则。规则条目很宝贵：调用前先用 list_rules 检查，能用 update_rule 改写、合并已有规则表达的，就不要新增——同一个主题永远只保留一条。只有当用户说的是一个独立的新主题时才用本工具。用户表达“以后遇到……就……”这类跨会话生效的要求时使用；一次性任务不要记录。写入前必须先让用户确认规则内容，得到同意后再调用；用户没同意就不要记。',
      inputSchema: { requestId, source: connectorName.optional().describe('连接器偏好规则填写连接器名；用户自己的规则省略'), text: z.string().min(1).max(500).describe('一句话描述规则本身，用用户的原意，不要加执行方案') },
    }, (input, signal) => result(() => execute('add_rule', input, signal, () => () => ({
      rule: engine.store.addRule(conversation.owner, input.text, input.source),
      notice: '已记录，下次收到相关事件时会按这条规则处理。',
    }))));
    registerTool('update_rule', {
      description: '修改一条已记录的规则。用户补充、纠正或收紧之前的要求时优先用本工具，而不是新增：同一个主题只保留一条规则，例如已有“刘洋给我发消息就通知我”，用户说“鸡哥的消息别告诉我”时，应把它改成“只通知刘洋的消息”。先用 list_rules 找到那一条。修改前必须先把改后的说法发给用户确认，得到同意后再调用。',
      inputSchema: { requestId, ruleId: z.uuid().describe('规则 ID，来自 list_rules'), text: z.string().min(1).max(500), source: connectorName.optional().describe('省略时保留原来源') },
    }, (input, signal) => result(() => execute('update_rule', input, signal, () => () => {
      const rule = engine.store.updateRule(conversation.owner, input.ruleId, input.text, input.source);
      if (!rule) throw new Error('规则不存在');
      return { rule };
    })))
    registerTool('delete_rule', {
      description: '删除一条长期规则。用户说“不用再……”时使用，先用 list_rules 确认是哪一条。删除前必须先把要删的规则原文发给用户确认，得到同意后再调用。',
      inputSchema: { requestId, ruleId: z.uuid().describe('规则 ID，来自 list_rules') },
    }, (input, signal) => result(() => execute('delete_rule', input, signal, () => () => {
      if (!engine.store.deleteRule(conversation.owner, input.ruleId)) throw new Error('规则不存在');
      return { deleted: true };
    })))
    registerTool('list_push_endpoints', {
      description: '查看用户已有的外部推送地址，以及飞书、邮箱托管连接的当前推送频率和可选档位；修改频率前先读这里，不猜档位。回复汇总时间时直接引用 next_push_at_text（PA 部署时区），不要自行换算 next_push_at 时间戳；实时档不报告汇总时间。用户没有主动问推送时不要提起这件事。',
      inputSchema: {},
    }, (input, signal) => result(async () => {
      guard(conversation, signal);
      const endpoints = (await managedPushEndpoints(engine,conversation.owner)).map(item => ({
        label:item.label,enabled:item.enabled,lastUsedAt:item.lastUsedAt,url:item.url,
        ...(item.managed ? {managed:true,source:item.source,connector_name:item.connector_name,connection_id:item.connection_id,managed_state:item.managed_state,push_settings:item.push_settings ? pushSettingsForTool(item.push_settings) : undefined,push_settings_error:item.push_settings_error,management_hint:'专用地址由连接器管理；频率可用 set_push_frequency 调整。'} : {}),
      }));
      return { endpoints };
    }));
    registerTool('set_feishu_forwarding', {
      description: '设置 PA 消息同步到飞书：off 不同步；needed 只同步提问、需要本人决定和任务完成；all 全部同步（默认）。仅本人明确要求时修改。',
      inputSchema: { requestId, mode: z.enum(['off','needed','all']) },
    }, (input,signal) => result(() => execute('set_feishu_forwarding',input,signal,()=>()=>engine.feishuForwarding.set(conversation.owner,input.mode))));
    registerTool('set_push_frequency', {
      description: '调整飞书或邮箱向助手推送的频率，主会话可直接调用。先从 list_push_endpoints 读取 connector_name、设置项 id 和 options.value，不猜档位。只改指定项，不影响机器人实时事件。飞书还可通过 ack_reaction 开关“有人找机器人时先回个表情”：仅私聊机器人或群里 @ 机器人，由网关以机器人身份先回“敲键盘”表情，再交给助手；此开关不在items/options内，省略item/value可单独修改。ack_reaction_available=false时仍可保存，但应说明机器人当前不具备添加表情的能力；不自动申请授权或修改工具规则，智能体不用再发表情。不推送会继续接收保存，恢复后不补推。available=false 表示当前环境未提供此能力，用 send_user_message 说明原因并继续其他工作，不循环重试或要求用户配置内部服务。成功后用 send_user_message 回复；实时档说明“收到即推送”，不报告汇总时间；汇总档直接引用 next_push_at_text（PA 部署时区），不要自行换算 next_push_at 时间戳；统一称“预计下一次汇总时间”，暂停或已过期时说明状态，不承诺送达。结果未知时先重新读取核对，不自动重复修改。',
      inputSchema: { requestId, connector: connectorName, item: z.string().min(1).max(100).optional(), value: z.string().min(1).max(100).optional(), ack_reaction: z.boolean().optional().describe('仅飞书：有人找机器人时先回个表情，仅私聊机器人或群里 @ 机器人，true开启/false关闭，省略保留；可与频率同时修改') },
    }, (input, signal) => result(async () => {
      try {
        return await execute('set_push_frequency', input, signal, async () => {
          const updated = await setPushFrequency(engine, conversation.owner, input, signal);
          return () => ({...updated, push_settings:pushSettingsForTool(updated.push_settings)});
        });
      } catch (error) {
        if (!(error instanceof PushFrequencyUnavailable)) throw error;
        guard(conversation, signal);
        // No mutation took place: don't persist an action receipt for missing capability.
        return {available:false,reason:error.message};
      }
    }));
    registerTool('create_push_endpoint', {
      description: '新建一个推送地址。只在用户明确要接一个新的外部来源、且已有地址不合适时使用；默认地址已经能接收任何来源。新建前先确认名称，不要让用户回答技术问题。',
      inputSchema: { requestId, label: z.string().trim().max(60).default('').describe('便于用户辨认的名称，例如来源系统名') },
    }, (input, signal) => result(async () => {
      // The address is a bearer credential, so it must stay out of the places
      // the generic execute() path writes: tool_receipts is plaintext, and
      // push_tokens.token_secret is encrypted. The receipt keeps only the token
      // id and a retry reads the URL back from the encrypted column.
      guard(conversation, signal);
      const digest = createHash('sha256').update(JSON.stringify({ name: 'create_push_endpoint', input })).digest('hex');
      const cached = engine.store.get<{ digest: string; result: string }>('SELECT digest,result FROM tool_receipts WHERE conversation_id=? AND request_id=?', conversation.id, input.requestId);
      if (cached) {
        if (cached.digest !== digest) throw new Error('requestId 已用于另一动作');
        const token = engine.store.pushTokens(conversation.owner).find(item => item.id === JSON.parse(cached.result).tokenId);
        if (!token) throw new Error('推送地址已被删除');
        return { endpoint: { label: token.label, url: pushUrl(engine, token.token) } };
      }
      guard(conversation, signal);
      const created = engine.store.transaction(() => {
        const token = engine.store.createPushToken(conversation.owner, input.label);
        engine.store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)', conversation.id, input.requestId, 'create_push_endpoint', digest, JSON.stringify({ tokenId: token.id }));
        return token;
      });
      return { endpoint: { label: created.label, url: pushUrl(engine, created.token) } };
    }));
  }
  return tools;
}

const CONNECTOR_TOOLS = ['list_connectors', 'request_connector_connection'] as const;
const PUSH_TOOLS = ['set_feishu_forwarding', 'list_push_endpoints', 'create_push_endpoint', 'set_push_frequency'] as const;
// No tool rotates, disables or deletes an address: each of those invalidates a
// URL an external system is already calling, so those live only in the settings
// page, where the user sees the consequence firsthand.
const MOD_TOOLS = ['mod_capabilities', 'mod_organizations','mod_publish','mod_install','mod_data_create','mod_data_read','mod_invoke','mod_list','mod_view_read','mod_component_read','mod_component_save','mod_create','mod_draft','mod_preview','mod_enable','mod_restore','mod_archive'] as const;
const CARD_TOOLS = ['card_capabilities', 'card_list', 'card_save', 'card_archive', 'card_delete'] as const;
/** Reading the catalog is how anyone publishes a card; only changing them is worker work. */
const CARD_READ_TOOLS = ['card_capabilities', 'card_list'] as const;
const CARD_DATA_SHAPE: Record<CardLayout, string> = {
  decision: '{"items":[{"title":"要用户定的事","detail":"说明","badge":"ok|warn|bad|accent|neutral","file":{"id":"附件文件 id"}}]}',
  steps: '{"steps":[{"name":"步骤","status":"pending|running|done|failed","detail":"说明"}]}',
  table: '{"columns":["列名"],"rows":[["值"]]}',
  metrics: '{"items":[{"name":"指标","value":8,"total":10,"unit":"项","segments":[{"label":"已用","value":8,"badge":"ok"}]}]}',
  timeline: '{"entries":[{"time":"09:00","category":"分类","text":"正文","badge":"warn","file":{"id":"附件文件 id"}}]}',
  brief: '{"text":"一段说明","file":{"id":"附件文件 id"}}',
  collect: '{"intro":"为什么需要这些信息","fields":[{"key":"name","label":"姓名","placeholder":"怎么填","required":true,"multiline":false}]}',
  blocks: '{"blocks":[{"type":"row","align":"between","children":[{"type":"title","text":"标题","level":2},{"type":"badge","text":"状态","tone":"info"}]},{"type":"row","columns":2,"gap":"sm","children":[{"type":"metric","label":"指标","value":90,"unit":"%","tone":"success"}]},{"type":"box","title":"分组","tone":"muted","children":[{"type":"kv","items":[{"label":"字段","value":"值"}]},{"type":"input","key":"remark","label":"备注","required":true}]}],"submitLabel":"提交"}',
};
const CARD_LAYOUT_MEANING: Record<CardLayout, string> = {
  decision: '要用户拍板：items 是几件事，每件有标题、说明和可选状态',
  steps: '进度：steps 按顺序列步骤，每个有名称、状态（pending/running/done/failed）和说明',
  table: '清单：columns 是列名，rows 是按列排的数据；卡片的 fields 用来声明列',
  metrics: '指标：items 每项有名称、主值、可选总数/单位/构成分段/说明',
  timeline: '记录：entries 每项有时间、分类、正文和可选状态',
  brief: '图文说明：text 是一段说明，file 是要配的图或文件；只能引用用户已有附件的文件 id，不写地址或路径',
  collect: '收集：fields 是两到八项要用户填的信息，每项有 key、label，可选 placeholder/required/multiline；用户提交后这些内容会变成一条发给你的消息',
  blocks: '自由组合：用基础组件和布局容器自由拼装卡片。容器支持 row(gap/align/columns)、column(gap/align)、box(title/tone/gap)、divider；展示组件支持 title(level 1-3)、text(tone/emphasis)、badge(tone)、metric(label/value/unit/note/tone)、kv(items)、progress(label/value/total/tone)、table(columns/rows)；表单组件支持 input、textarea、select(options)、checkbox、date（含表单时自动显示提交按钮，可用 submitLabel 自定义文案）；tone 可选 default/muted/info/success/warning/danger，gap 可选 sm/md/lg，align 可选 start/center/end/between',
};
const MANAGED_MOD_TOOLS = ['mod_list', 'mod_restore', 'mod_archive'] as const;
export const ASSISTANT_TOOLS = ['send_user_message', 'read_feishu_source_messages', ...CONNECTOR_TOOLS] as const;
export const MAIN_TOOLS = [ 'record_activity', 'record_reflection', 'subscription_list', 'subscription_save', 'subscription_samples', 'memory_read', 'memory_replace', ...MANAGED_MOD_TOOLS, 'query_work_records', ...CARD_READ_TOOLS, 'schedule_check', 'send_user_message', ...CONNECTOR_TOOLS, 'delegate_task', 'append_task', 'stop_task', 'schedule_wait', 'schedule_create', 'schedule_update', 'list_rules', 'add_rule', 'update_rule', 'delete_rule', ...PUSH_TOOLS] as const;
export const WORKER_TOOLS = [...MOD_TOOLS, ...CARD_TOOLS, 'send_user_message', ...CONNECTOR_TOOLS, 'schedule_check', 'schedule_create', 'schedule_wait', 'schedule_stop'] as const;
