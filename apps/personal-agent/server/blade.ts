import { BladeApplicationClient, type BladeClient, type AgentSession, type ToolProvider, type ProviderTool, type ToolProviderOptions, type UpdateSessionConfigurationRequest } from '@blade-hq/agent-client';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DISABLED_TOOLS, type Config } from './config.js';
import { type Store, hash, type ConversationRow, type CommandRow } from './store.js';

interface ToolCatalog {
  forOwner(owner: string): ProviderTool[];
  namesForRole(role: ConversationRow['role']): string[];
}

function hasActiveExecution(status: string) {
  return status === 'running' || status === 'waiting_for_input';
}

export class BladeRuntime {
  private application: BladeApplicationClient;
  private providers = new Map<string, ToolProvider>();
  private legacyProviders = new Map<string, ToolProvider>();
  private clients = new Map<string, BladeClient>();
  private statusWatches = new Map<string, () => void>();
  private sessions = new Map<string, Promise<AgentSession>>();
  private configured = new Set<string>();
  private configurationFailures = new Map<string, { sessionId: string; version: string; message: string }>();
  configurationError(conversationId: string) { return this.configurationFailures.get(conversationId)?.message; }
  retryConfiguration(conversationId: string) {
    this.configurationFailures.delete(conversationId);
  }
  private configurationSyncs = new Map<string, Promise<boolean>>();
  private baseSolutionFiles?: { path: string; content: string }[];
  private groups = new Map<string, Promise<string>>();
  constructor(private store: Store, private config: Config, private observe: (conversation: ConversationRow, session: AgentSession) => void, private tools: ToolCatalog, private onStatus: (conversation: ConversationRow, executionId?: string) => void = () => {}, private context?: (conversation: ConversationRow, arguments_: Record<string, unknown>, context: Parameters<NonNullable<ToolProviderOptions['getContext']>>[1]) => Promise<import('@blade-hq/agent-client').ContextAttachment[]>, private onRetire?: (conversation: ConversationRow) => void) { this.application = new BladeApplicationClient({ baseUrl: config.baUrl }); }
  client(owner: string) {
    let client = this.clients.get(owner);
    if (!client) {
      client = this.application.forUser(owner, { token: this.store.token(owner), tokenStorage: 'memory' });
      const changed = ({ sessionId, chatRunId }: { sessionId: string; chatRunId?: string }) => {
        const conversation = this.store.sessionConversation(owner, sessionId);
        if (conversation && this.statusWatches.has(conversation.id)) this.onStatus(conversation, chatRunId);
      };
      client.hub.on('runStarted', changed);
      client.hub.on('runEnded', changed);
      client.hub.on('runError', changed);
      this.clients.set(owner, client);
    }
    return client;
  }
  bindInputOrigins(command: CommandRow, request: { sessionId: string; requestId: string }, signal?: AbortSignal) {
    // Old/shared PATs and parent-selected child accounts retain ordinary input delivery,
    // but cannot attest owner origins. BA treats the missing attestation as unknown.
    if (!this.store.token(command.owner).startsWith('ba-purpose-v1.backend.')) return;
    return this.store.origins.bind(this.client(command.owner), command, request.sessionId, request.requestId, signal);
  }
  async executionOrigins(owner: string, sessionId: string, executionId: string, signal?: AbortSignal) {
    if (!this.store.token(owner).startsWith('ba-purpose-v1.backend.')) return undefined;
    return this.client(owner).actionOrigins.execution(sessionId, executionId, signal);
  }
  updateToken(owner: string) {
    const conversations = this.store.all<ConversationRow>('SELECT * FROM conversations WHERE owner=?', owner);
    for (const conversation of conversations) {
      this.configurationSyncs.delete(conversation.id);
      this.releaseLegacyProvider(conversation.id);
    }
    this.clients.get(owner)?.setToken(this.store.token(owner));
    for (const conversation of conversations) {
      this.sessions.delete(conversation.id);
      this.statusWatches.get(conversation.id)?.();
      this.statusWatches.delete(conversation.id);
      this.watchStatus(conversation);
    }
    void this.ensureProvider(owner).catch(() => {});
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
  async ensureProvider(owner: string) {
    let provider = this.providers.get(owner);
    if (!provider) {
      provider = this.registerProvider(owner, this.store.providerRoute(owner));
      this.providers.set(owner, provider);
    }
    await provider.ready();
  }
  private registerProvider(owner: string, route: { providerId: string; capability: string }, conversation?: ConversationRow) {
    const tools = this.tools.forOwner(owner);
    const scopedTools = conversation ? tools.map(tool => ({
      ...tool,
      handler: async (args: Record<string, unknown>, context: Parameters<ProviderTool['handler']>[1]) => {
        if (context.sessionId !== conversation.ba_id) throw new Error('会话来源无效');
        return tool.handler(args, context);
      },
    })) : tools;
    return this.client(owner).connectToolProvider({ ...route, tools: scopedTools, getContext: this.context ? (args, context) => {
      const current = this.store.sessionConversation(owner, context.sessionId);
      if (!current || (conversation && current.id !== conversation.id)) throw new Error('该会话在个人助手中不存在或已重置，无法调用助手工具');
      return this.context!(current, args, context);
    } : undefined });
  }
  private releaseLegacyProvider(conversationId: string) {
    this.legacyProviders.get(conversationId)?.dispose();
    this.legacyProviders.delete(conversationId);
  }
  watchStatus(conversation: ConversationRow) {
    if (!conversation.ba_id || conversation.archived || !['main', 'assistant', 'worker'].includes(conversation.role) || this.statusWatches.has(conversation.id)) return;
    this.statusWatches.set(conversation.id, this.client(conversation.owner).hub.watchStatus(conversation.ba_id));
  }
  peek(conversation: ConversationRow): AgentSession | undefined {
    return conversation.ba_id ? this.clients.get(conversation.owner)?.hub.peek(conversation.ba_id) : undefined;
  }
  async connect(conversationId: string) {
    const conversation = this.store.conversation(conversationId);
    if (!conversation) throw new Error('助手已重置');
    await this.ensureProvider(conversation.owner);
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
      const created = await client.sessions.createSessionWithRequest({
        intent: `personal-agent:${conversation.id} ${conversation.title}`,
        ...this.settings(conversation),
        session_solution_files: this.solutionFiles(conversation),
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
    this.watchStatus(conversation);
    const session = await client.hub.connect(conversation.ba_id!, { setup: s => this.observe(conversation, s) });
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    await this.ensureConfiguration(conversation);
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    return session;
  }
  private solutionFiles(conversation: ConversationRow) {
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
    if (!['worker', 'assistant'].includes(conversation.role)) {
      const content = '当前规则通过执行时 Context 提供，以最新完整规则为准。';
      files.push({ path: 'AGENTS.md.j2', content: `{{ ${JSON.stringify(content)} }}` });
    }
    return files;
  }
  private settings(conversation: ConversationRow) {
    const tools = this.tools.namesForRole(conversation.role);
    const disabledTools = ['main', 'assistant'].includes(conversation.role) ? [...DISABLED_TOOLS] : [...DISABLED_TOOLS, 'builtin:AskUserQuestion'];
    const route = tools.length ? this.store.providerRoute(conversation.owner) : undefined;
    return {
      biz_role_id: conversation.role,
      memory_enabled: false,
      compaction_preference: conversation.role === 'main' ? 'economical' as const : 'default' as const,
      skip_confirmations: true,
      disable_tools: disabledTools,
      mcp_sources: route ? [{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, bearer_token: route.capability,
        description: '个人助手的消息、任务、定时安排与长期目标管理',
        exposure: 'eager' as const, include_tools: tools,
      }] : [],
    };
  }
  private desiredConfiguration(conversation: ConversationRow) {
    const settings = this.settings(conversation);
    const files = this.solutionFiles(conversation);
    const version = `pa-20261013-rpc-1-${hash(JSON.stringify({ files, ...settings })).slice(0, 32)}`;
    return { ...settings, version, session_solution_files: files };
  }
  configurationVersion(conversation: ConversationRow) {
    return this.desiredConfiguration(conversation).version;
  }
  needsConfigurationSync(conversationId: string) {
    if (this.configured.has(conversationId)) return false;
    if (!this.configurationFailures.has(conversationId)) return true;
    const conversation = this.store.conversation(conversationId);
    return !!conversation && !this.configurationPaused(conversation);
  }
  private configurationPaused(conversation: ConversationRow) {
    const failure = this.configurationFailures.get(conversation.id);
    return !!failure && failure.sessionId === conversation.ba_id && failure.version === this.configurationVersion(conversation);
  }
  ensureConfiguration(conversation: ConversationRow): Promise<boolean> {
    if (this.configured.has(conversation.id)) return Promise.resolve(true);
    if (this.configurationPaused(conversation)) {
      // A rejection pauses the upgrade. A live run can still accept input under
      // its admitted configuration. Confirm its status before allowing delivery.
      if (conversation.ba_id && hasActiveExecution(this.peek(conversation)?.getState().status ?? '')) {
        return this.client(conversation.owner).sessions.getSession(conversation.ba_id)
          .then(session => hasActiveExecution(session.status), () => false);
      }
      return Promise.resolve(false);
    }
    let pending = this.configurationSyncs.get(conversation.id);
    if (!pending) {
      const isCurrent = () => this.configurationSyncs.get(conversation.id) === pending;
      pending = this.syncConfiguration(conversation, isCurrent).finally(() => {
        if (isCurrent()) this.configurationSyncs.delete(conversation.id);
      });
      this.configurationSyncs.set(conversation.id, pending);
    }
    return pending;
  }
  private async syncConfiguration(conversation: ConversationRow, isCurrent: () => boolean) {
    if (!conversation.ba_id) return false;
    const client = this.client(conversation.owner);
    let version: string | undefined;
    let phase = 'version';
    let legacyRoute = false;
    try {
      const desired = this.desiredConfiguration(conversation);
      version = desired.version;
      phase = 'query';
      const current = await client.sessions.getSessionConfiguration(conversation.ba_id);
      if (!isCurrent()) return false;
      if (current.version !== version) {
        legacyRoute = current.configuration.mcp_sources.some(source => source.url === `blade-rpc://${conversation.id}`);
        phase = 'read-status';
        const status = (await client.sessions.getSession(conversation.ba_id)).status;
        if (!isCurrent()) return false;
        // A live execution keeps its admitted configuration. BA owns whether
        // this input supplements it or waits; retry the configuration upgrade later.
        if (hasActiveExecution(status)) return true;
        const request: UpdateSessionConfigurationRequest = { ...desired, expected_revision: current.revision };
        phase = 'apply';
        const applied = await client.sessions.updateSessionConfiguration(conversation.ba_id, request);
        if (applied.version !== version) throw new Error('BA 未确认目标配置版本');
      }
      if (!isCurrent() || !this.store.conversation(conversation.id)) return false;
      legacyRoute = false;
      this.releaseLegacyProvider(conversation.id);
      this.configured.add(conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'configuration_applied', { version }, `configuration:${version}`);
      if (this.configurationFailures.delete(conversation.id)) this.store.event(conversation.owner);
      return true;
    } catch (error) {
      if (isCurrent() && this.store.conversation(conversation.id)) {
        const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : null;
        const detail = error instanceof Error ? error.message : '';
        let message = '会话配置同步尚未成功，待发送消息已保留；PA 将自动重新查询并重试。如持续失败，请管理员检查配置与服务状态。';
        if ((phase === 'query' || phase === 'apply') && status === 422 && version && conversation.ba_id) {
          let reason = 'BA 拒绝了本次会话配置。请管理员核对会话配置和 BA 日志。';
          if (detail.includes('MCP 来源缺少已配置工具')) {
            reason = '助手工具目录与会话配置不一致。请管理员核对 PA 工具注册和部署版本。';
          } else if (/(?:Solution.*快照|运行技能不可用|运行技能副本|本地运行副本|运行副本含符号链接)/s.test(detail)) {
            reason = '助手所需文件缺失或存在冲突。请管理员核对 Blade OS HOME、会话运行技能目录与冻结技能副本。';
          }
          message = `助手无法接收新消息。${reason}待发送消息已保留，此配置版本的自动重试已暂停。配置更新后会重新检查。若已修复原配置，可手动重试或重启 PA 服务。`;
          this.configurationFailures.set(conversation.id, { sessionId: conversation.ba_id, version, message });
          this.store.event(conversation.owner);
        }
        this.store.debug(conversation.owner, conversation.id, 'configuration_error', {
          version, phase, status, baSessionId: conversation.ba_id, message,
        }, `configuration-error:${version}:${phase}:${status}`);
      }
      return false;
    } finally {
      if (legacyRoute && isCurrent() && !this.legacyProviders.has(conversation.id)) {
        const current = this.store.conversation(conversation.id);
        if (current && !current.archived && current.ba_id === conversation.ba_id) {
          this.legacyProviders.set(conversation.id, this.registerProvider(conversation.owner, {
            providerId: conversation.id, capability: this.store.decrypt(current.capability),
          }, current));
        }
      }
    }
  }
  releaseSession(conversationId: string, session: AgentSession) {
    this.sessions.delete(conversationId);
    session.dispose();
  }
  async retire(conversation: ConversationRow) {
    this.onRetire?.(conversation);
    this.configurationSyncs.delete(conversation.id);
    this.releaseLegacyProvider(conversation.id);
    this.statusWatches.get(conversation.id)?.();
    this.statusWatches.delete(conversation.id);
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
  dispose() {
    this.configurationSyncs.clear();
    for (const id of this.legacyProviders.keys()) this.releaseLegacyProvider(id);
    for (const release of this.statusWatches.values()) release();
    this.statusWatches.clear();
    for (const provider of this.providers.values()) provider.dispose();
    this.providers.clear();
    for (const client of this.clients.values()) { client.hub.disposeAll(); client.socket().disconnect(); }
    this.application.dispose();
    this.clients.clear();
    this.sessions.clear();
    this.configured.clear();
    this.configurationFailures.clear();
  }
}
