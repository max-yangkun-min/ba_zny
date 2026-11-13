import { connectorGuide, type ConnectorGuide } from './connector-guides.js';
import { BladeApplicationClient, BladeClient, type AgentSession, type ToolProvider, type ProviderTool, type ToolProviderOptions, type UpdateSessionConfigurationRequest } from '@blade-hq/agent-client';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DISABLED_TOOLS, type Config } from './config.js';
import { Store, hash, type ConversationRow, type CommandRow } from './store.js';
import { MAIN_TOOLS, WORKER_TOOLS, ASSISTANT_TOOLS } from './tools.js';

export class BladeRuntime {
  private application: BladeApplicationClient;
  private providers = new Map<string, ToolProvider>();
  private clients = new Map<string, BladeClient>();
  private sessions = new Map<string, Promise<AgentSession>>();
  private configured = new Map<string, string>();
  private configurationFailures = new Map<string, { rules: string; message: string }>();
  configurationError(conversationId: string) { return this.configurationFailures.get(conversationId)?.message; }
  retryConfiguration(conversationId: string) {
    this.configurationFailures.delete(conversationId);
    const conversation = this.store.conversation(conversationId);
    if (conversation) this.retryConnectorGuide(conversation.owner);
  }
  private configurationSyncs = new Map<string, Promise<boolean>>();
  private guideContents = new Map<string, { key: string; content: string }>();
  private guideErrors = new Map<string, string>();
  connectorGuideError(owner: string) { return this.guideErrors.get(owner); }
  private disposed = false;
  private guideControllers = new Set<AbortController>();
  private guideReads = new Map<string, Promise<boolean>>();
  private guideRetries = new Map<string, { key: string; delay: number; nextAttempt: number }>();
  retryConnectorGuide(owner: string) { this.guideRetries.delete(owner); }
  private baseSolutionFiles?: { path: string; content: string }[];
  private groups = new Map<string, Promise<string>>();
  constructor(private store: Store, private config: Config, private observe: (conversation: ConversationRow, session: AgentSession) => void, private tools?: (conversation: ConversationRow) => ProviderTool[], private wake: () => void = () => {}, private context?: (conversation: ConversationRow, arguments_: Record<string, unknown>, context: Parameters<NonNullable<ToolProviderOptions['getContext']>>[1]) => Promise<import('@blade-hq/agent-client').ContextAttachment[]>) { this.application = new BladeApplicationClient({ baseUrl: config.baUrl }); }
  client(owner: string) {
    let client = this.clients.get(owner);
    if (!client) { client = this.application.forUser(owner, { token: this.store.token(owner), tokenStorage: 'memory' }); this.clients.set(owner, client); }
    return client;
  }
  bindInputOrigins(command: CommandRow, request: { sessionId: string; requestId: string }, signal?: AbortSignal) {
    // Old/shared PATs and parent-selected child accounts retain ordinary input delivery,
    // but cannot attest owner origins. BA treats the missing attestation as unknown.
    if (!this.store.token(command.owner).startsWith('ba-purpose-v1.backend.')) return;
    return this.store.origins.bind(this.client(command.owner), command, request.sessionId, request.requestId, signal);
  }
  async executionOrigins(owner: string, sessionId: string, executionId: string) {
    if (!this.store.token(owner).startsWith('ba-purpose-v1.backend.')) return undefined;
    return this.client(owner).actionOrigins.execution(sessionId, executionId);
  }
  updateToken(owner: string) {
    this.retryConnectorGuide(owner);
    this.clients.get(owner)?.setToken(this.store.token(owner));
    for (const conversation of this.store.all<ConversationRow>('SELECT * FROM conversations WHERE owner=?', owner)) this.sessions.delete(conversation.id);
  }
  private group(owner: string): Promise<string> {
    const saved = this.store.get<{ group_id: string }>('SELECT group_id FROM workspace_groups WHERE owner=?', owner);
    if (saved) return Promise.resolve(saved.group_id);
    let pending = this.groups.get(owner);
    if (!pending) {
      pending = (async () => {
        const client = this.client(owner);
        const name = `个人助手 · ${hash(owner).slice(0, 12)}`;
        const existing = (await client.chatGroups.list()).find(g => g.name === name && g.role === 'owner');
        const group = existing ?? await client.chatGroups.create({ name, initiator: 'sdk' });
        this.store.run('INSERT INTO workspace_groups(owner,group_id) VALUES(?,?)', owner, group.id);
        return group.id;
      })().finally(() => this.groups.delete(owner));
      this.groups.set(owner, pending);
    }
    return pending;
  }
  async ensureProvider(conversation: ConversationRow) {
    let provider = this.providers.get(conversation.id);
    if (!provider) {
      if (!this.tools) throw new Error('应用工具未注册');
      provider = this.client(conversation.owner).connectToolProvider({ providerId: conversation.id, capability: this.store.decrypt(conversation.capability), tools: this.tools(conversation), getContext: this.context ? (args, context) => {
        const current = this.store.conversation(conversation.id);
        if (!current || current.ba_id !== context.sessionId) throw new Error('上下文会话已失效');
        return this.context!(current, args, context);
      } : undefined });
      this.providers.set(conversation.id, provider);
    }
    await provider.ready();
  }
  peek(conversation: ConversationRow): AgentSession | undefined {
    return conversation.ba_id ? this.clients.get(conversation.owner)?.hub.peek(conversation.ba_id) : undefined;
  }
  async connect(conversationId: string) {
    const conversation = this.store.conversation(conversationId);
    if (!conversation) throw new Error('助手已重置');
    await this.ensureProvider(conversation);
    let promise = this.sessions.get(conversationId);
    if (!promise) {
      promise = this.open(conversationId).catch(error => { this.sessions.delete(conversationId); throw error; });
      this.sessions.set(conversationId, promise);
    }
    return promise;
  }
  private async open(conversationId: string) {
    let conversation = this.store.conversation(conversationId)!;
    const client = this.client(conversation.owner);
    if (!conversation.ba_id) {
      const groupId = conversation.role === 'assistant' ? undefined : await this.group(conversation.owner);
      void this.prepareConnectorGuide(conversation);
      const created = await client.sessions.createSessionWithRequest({
        intent: `personal-agent:${conversation.id} ${conversation.title}`,
        ...this.settings(conversation),
        session_solution_files: this.solutionFiles(this.rulesState(conversation)),
        chat_group_id: groupId,
      });
      if (!this.store.conversation(conversationId)) {
        await client.json('POST', `/api/sessions/${encodeURIComponent(created.session_id)}/stop`).catch(() => undefined);
        throw new Error('助手已重置');
      }
      this.store.run('UPDATE conversations SET ba_id=? WHERE id=?', created.session_id, conversation.id);
      const current = this.store.conversation(conversationId);
      if (!current) throw new Error('助手已重置');
      conversation = current;
    }
    if (!this.store.conversation(conversationId)) throw new Error('助手已重置');
    if (!this.store.conversation(conversationId)) throw new Error('助手已重置');
    const session = await client.hub.connect(conversation.ba_id!, { setup: s => this.observe(conversation, s) });
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    await this.ensureConfiguration(conversation);
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    return session;
  }
  private guideKey(guide: ConnectorGuide) { return `${guide.pending_id}:${guide.revision}`; }
  connectorGuideReady(conversation: ConversationRow): boolean {
    const guide = connectorGuide(this.store, conversation.owner);
    return !!(guide?.available && guide.pending_id && this.guideContents.get(conversation.owner)?.key === this.guideKey(guide));
  }
  // Background preparation only: callers may observe readiness, never await it on input delivery.
  async prepareConnectorGuide(conversation: ConversationRow): Promise<boolean> {
    if (this.disposed) return false;
    if (conversation.role !== 'main') return true;
    const guide = connectorGuide(this.store, conversation.owner);
    if (!guide?.pending_id || !guide.available) { this.guideContents.delete(conversation.owner); this.guideErrors.delete(conversation.owner); this.guideRetries.delete(conversation.owner); return false; }
    const key = this.guideKey(guide);
    if (this.guideContents.get(conversation.owner)?.key === key) return true;
    const readKey = `${conversation.owner}:${key}`;
    const previous = this.guideReads.get(readKey);
    if (previous) return previous;
    const retry = this.guideRetries.get(conversation.owner);
    if (retry?.key === key && Date.now() < retry.nextAttempt) return false;
    if (retry?.key !== key) this.guideRetries.delete(conversation.owner);
    const controller = new AbortController();
    this.guideControllers.add(controller);
    const pending = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort!: () => void;
      try {
        const cancelled = new Promise<never>((_resolve, reject) => {
          abort = () => reject(new Error('连接引导读取已取消或超时'));
          controller.signal.addEventListener('abort', abort, {once:true});
          timer = setTimeout(() => controller.abort(), 1500);
        });
        const section = await Promise.race([
          this.client(conversation.owner).connectors.guide(guide.name, 'first-connection', {signal:controller.signal}),
          cancelled,
        ]);
        if (this.disposed || !this.store.conversation(conversation.id)) return false;
        const current = connectorGuide(this.store, conversation.owner);
        if (!current?.available || this.guideKey(current) !== key) return false;
        this.guideContents.set(conversation.owner, { key, content: section.content });
        this.guideRetries.delete(conversation.owner);
        if (this.guideErrors.delete(conversation.owner)) this.store.event(conversation.owner, 'rules');
        this.wake();
        return true;
      } catch {
        if (this.disposed || !this.store.conversation(conversation.id)) return false;
        const current = connectorGuide(this.store, conversation.owner);
        if (!current?.available || this.guideKey(current) !== key) return false;
        // One owner/current-guide retry record; a failure never turns each tick into a new request.
        const prior = this.guideRetries.get(conversation.owner);
        const delay = Math.min(prior?.key === key ? prior.delay * 2 : 30_000, 600_000);
        this.guideRetries.set(conversation.owner, { key, delay, nextAttempt: Date.now() + delay });
        // Only the guide input waits; unrelated user messages must remain usable.
        const message = '连接引导暂时无法读取，待引导记录已保留。请稍后点“重新设置”重试，其他消息可以继续。';
        if (!this.guideErrors.has(conversation.owner)) { this.guideErrors.set(conversation.owner, message); this.store.event(conversation.owner, 'rules'); }
        this.store.debug(conversation.owner, conversation.id, 'connector_guide_error', { message: '连接引导暂时无法读取，待引导记录已保留，请稍后重试。' }, `connector-guide:${key}`);
        return false;
      } finally {
        if (timer) clearTimeout(timer);
        controller.signal.removeEventListener('abort', abort);
        this.guideControllers.delete(controller);
      }
    })().finally(() => this.guideReads.delete(readKey));
    this.guideReads.set(readKey, pending);
    return pending;
  }
  private rulesState(conversation: ConversationRow) {
    if (['worker', 'assistant'].includes(conversation.role)) return undefined;
    const guide = connectorGuide(this.store, conversation.owner);
    const cached = this.guideContents.get(conversation.owner);
    const guidance = conversation.role === 'main' && guide?.available && guide.pending_id && cached?.key === this.guideKey(guide)
      ? `\n\n# 待完成的连接引导\n本次引导标识：${guide.pending_id}；规则来源：${guide.name}。\n先 list_rules；用户确认并保存后，调用 complete_connector_guide（guideId 为本次标识）。\n${cached.content}` : '';
    return { revision: this.store.rulesRevision(conversation.owner), content: this.store.rulesMarkdown(conversation.owner), guidance };
  }
  private solutionFiles(rules?: { revision: number; content: string; guidance?: string }) {
    const files: { path: string; content: string }[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(resolve('solution', directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) files.push({ path, content: readFileSync(resolve('solution', path), 'utf8') });
        else throw new Error(`方案不支持符号链接：${path}`);
      }
    };
    if (!this.baseSolutionFiles) { visit(''); this.baseSolutionFiles = files.slice(); }
    else files.push(...this.baseSolutionFiles);
    if (rules !== undefined) {
      const content = '# 用户设置的规则\n\n用户当次要求优先；以下是当前完整规则，替换此前版本。\n' + (rules.content || '当前没有规则。') + (rules.guidance ?? '');
      files.push({ path: 'AGENTS.md.j2', content: `{# rules revision ${rules.revision} #}\n{{ ${JSON.stringify(content)} }}` });
    }
    return files;
  }
  private settings(conversation: ConversationRow) {
    const tools = conversation.role === 'assistant' ? [...ASSISTANT_TOOLS] : conversation.task_id ? [...WORKER_TOOLS] : [...MAIN_TOOLS];
    const disabledTools = ['main', 'assistant'].includes(conversation.role) ? [...DISABLED_TOOLS] : [...DISABLED_TOOLS, 'builtin:AskUserQuestion'];
    return {
      biz_role_id: conversation.role,
      memory_enabled: false,
      compaction_preference: conversation.role === 'main' ? 'economical' as const : 'default' as const,
      skip_confirmations: true,
      disable_tools: disabledTools,
      mcp_sources: tools.length ? [{ id: 'personal-assistant', url: `blade-rpc://${conversation.id}`, bearer_token: this.store.decrypt(conversation.capability),
        description: '个人助手的消息、任务、定时安排与长期目标管理',
        exposure: 'eager' as const, include_tools: tools,

      }] : [],
    };
  }
  configurationVersion(conversation: ConversationRow, rules = this.rulesState(conversation)) {
    const settings = this.settings(conversation);
    return `pa-20261013-rpc-1-${hash(JSON.stringify({ files: this.solutionFiles(rules), ...settings })).slice(0, 32)}`;
  }
  needsConfigurationSync(conversationId: string) {
    const conversation = this.store.conversation(conversationId);
    return !!conversation && (!this.configured.has(conversationId) || this.configured.get(conversationId) !== JSON.stringify(this.rulesState(conversation) ?? null));
  }
  ensureConfiguration(conversation: ConversationRow): Promise<boolean> {
    const failure = this.configurationFailures.get(conversation.id);
    if (failure?.rules === JSON.stringify(this.rulesState(conversation) ?? null)) return Promise.resolve(false);
    this.configurationFailures.delete(conversation.id);
    if (!this.needsConfigurationSync(conversation.id)) return Promise.resolve(true);
    let pending = this.configurationSyncs.get(conversation.id);
    if (!pending) {
      pending = this.syncConfiguration(conversation).finally(() => this.configurationSyncs.delete(conversation.id));
      this.configurationSyncs.set(conversation.id, pending);
    }
    return pending;
  }
  private async syncConfiguration(conversation: ConversationRow) {
    if (!conversation.ba_id) return false;
    const client = this.client(conversation.owner);
    void this.prepareConnectorGuide(conversation);
    const rules = this.rulesState(conversation);
    let version: string | undefined;
    let phase = 'version';
    try {
      version = this.configurationVersion(conversation, rules);
      phase = 'query';
      const current = await client.sessions.getSessionConfiguration(conversation.ba_id);
      if (current.version !== version) {
        phase = 'read-status';
        const status = (await client.sessions.getSession(conversation.ba_id)).status;
        // A live execution keeps its admitted configuration. BA owns whether
        // this input supplements it or waits; retry the configuration upgrade later.
        if (status === 'running') return true;
        if (status === 'waiting_for_input') return true;
        const request: UpdateSessionConfigurationRequest = {
          ...this.settings(conversation), version, expected_revision: current.revision,
          session_solution_files: this.solutionFiles(rules),
        };
        phase = 'apply';
        const applied = await client.sessions.updateSessionConfiguration(conversation.ba_id, request);
        if (applied.version !== version) throw new Error('BA 未确认目标配置版本');
      }
      if (!this.store.conversation(conversation.id)) return false;
      this.configured.set(conversation.id, JSON.stringify(rules ?? null));
      this.store.debug(conversation.owner, conversation.id, 'configuration_applied', { version }, `configuration:${version}`);
      return true;
    } catch (error) {
      if (this.store.conversation(conversation.id)) {
        const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : null;
        const detail = error instanceof Error ? error.message : '';
        if (status === 422 && /(?:Solution.*快照|运行技能不可用|运行技能副本|本地运行副本|运行副本含符号链接)/s.test(detail)) {
          const reason = /冲突|符号链接/.test(detail) ? '助手文件存在冲突。' : '助手所需文件缺失或不完整。';
          this.configurationFailures.set(conversation.id, {
            rules: JSON.stringify(rules ?? null),
            message: `助手无法接收新消息：${reason}消息已保留，自动重试已暂停；重复重试不会修复此问题。部署人员请核对 BA 用户对应的 Blade OS HOME、会话运行技能目录与冻结技能副本，保留已有文件并修复缺失或冲突。修复后重启 PA 服务，系统会重新检查配置并继续发送原消息。`,
          });
          this.store.event(conversation.owner);
        }
        this.store.debug(conversation.owner, conversation.id, 'configuration_error', {
          version, phase, status, baSessionId: conversation.ba_id, message: this.configurationError(conversation.id) ?? '会话配置同步尚未成功，待发送消息已保留；PA 将自动重新查询并重试。如持续失败，请管理员检查配置与服务状态。',
        }, `configuration-error:${version}:${phase}:${status}`);
      }
      return false;
    }
  }
  releaseProvider(conversationId: string) {
    this.providers.get(conversationId)?.dispose();
    this.providers.delete(conversationId);
  }
  releaseSession(conversationId: string, session: AgentSession) {
    this.releaseProvider(conversationId);
    this.sessions.delete(conversationId);
    this.configured.delete(conversationId);
    this.configurationFailures.delete(conversationId);
    session.dispose();
  }
  async retire(conversation: ConversationRow) {
    this.releaseProvider(conversation.id);
    const connected = this.sessions.get(conversation.id);
    this.sessions.delete(conversation.id);
    this.configured.delete(conversation.id);
    this.configurationFailures.delete(conversation.id);
    if (!conversation.ba_id && !connected) return;
    let session: AgentSession | undefined;
    try {
      session = connected ? await connected.catch(() => undefined) : undefined;
      if (!session && conversation.ba_id) session = await this.client(conversation.owner).hub.connect(conversation.ba_id);
      if (session) {
        for (const item of session.getState().queue.items) if (item.status === 'pending') {
          const result = await session.cancelQueuedMessage(item.id, item.version);
          if (!result.ok) throw new Error('旧会话待执行消息取消失败');
        }
      }
    } finally {
      try { if (conversation.ba_id) await this.client(conversation.owner).json('POST', `/api/sessions/${encodeURIComponent(conversation.ba_id)}/stop`); }
      finally { session?.dispose(); }
    }
  }
  async file(conversation: ConversationRow, path: string, signal: AbortSignal) {
    if (!conversation.ba_id) throw new Error('执行会话尚未创建');
    const response = await this.client(conversation.owner).fetch('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id)}/files/${encodeURIComponent(path)}`, { signal });
    if (!response.ok) throw new Error(`无法读取文件（${response.status}）`);
    const reader = response.body?.getReader(); if (!reader) throw new Error('文件为空');
    let size = 0; const chunks: Buffer[] = [];
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.byteLength; if (size > 20 * 1024 * 1024) throw new Error('附件不能超过 20 MB'); chunks.push(Buffer.from(part.value));
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return Buffer.concat(chunks);
  }
  async upload(conversation: ConversationRow, fileId: string) {
    const file = this.store.file(conversation.owner, fileId); if (!file) throw new Error('附件不存在');
    const name = `${file.id}-${file.name.replace(/[^\p{L}\p{N}._-]/gu, '_')}`;
    const result = await this.client(conversation.owner).sessions.uploadFiles(conversation.ba_id!, 'uploads', [new File([new Uint8Array(await this.store.fileBytes(fileId))], name, { type: file.mime })]);
    if (result.failed.length || !result.uploaded.length) throw new Error('附件传给执行会话失败');
    const uploaded = result.results[0]?.path ?? name;
    return uploaded.startsWith('/') || uploaded.startsWith('uploads/') ? uploaded : `uploads/${uploaded}`;
  }
  dispose() { this.disposed = true; for (const controller of this.guideControllers) controller.abort(); this.guideControllers.clear(); for (const provider of this.providers.values()) provider.dispose(); this.providers.clear(); for (const client of this.clients.values()) { client.hub.disposeAll(); client.socket().disconnect(); } this.application.dispose(); this.clients.clear(); this.sessions.clear(); this.configured.clear(); this.configurationFailures.clear(); }
}
