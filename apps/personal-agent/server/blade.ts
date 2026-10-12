import { BladeClient, type AgentSession, type UpdateSessionConfigurationRequest, getTextContent } from '@blade-hq/agent-client';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { BA_URL, DISABLED_TOOLS, type Config } from './config.js';
import { Store, hash, type ConversationRow } from './store.js';

export class BladeRuntime {
  private clients = new Map<string, BladeClient>();
  private sessions = new Map<string, Promise<AgentSession>>();
  private configured = new Set<string>();
  private configurationSyncs = new Map<string, Promise<boolean>>();
  private groups = new Map<string, Promise<string>>();
  constructor(private store: Store, private config: Config, private observe: (conversation: ConversationRow, session: AgentSession) => void) {}
  client(owner: string) {
    let client = this.clients.get(owner);
    if (!client) { client = new BladeClient({ baseUrl: BA_URL, token: this.store.token(owner), tokenStorage: 'memory' }); this.clients.set(owner, client); }
    return client;
  }
  updateToken(owner: string) { this.clients.get(owner)?.setToken(this.store.token(owner)); }
  private group(owner: string): Promise<string> {
    const saved = this.store.get<{ group_id: string }>('SELECT group_id FROM workspace_groups WHERE owner=?', owner);
    if (saved) return Promise.resolve(saved.group_id);
    let pending = this.groups.get(owner);
    if (!pending) {
      pending = (async () => {
        const client = this.client(owner);
        // Recover a group created before a crash without creating duplicates.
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
  async ensureWorkspace(conversation: ConversationRow): Promise<boolean> {
    if (!conversation.ba_id) return false;
    if (this.store.get('SELECT 1 FROM workspace_bindings WHERE conversation_id=?', conversation.id)) return true;
    const groupId = await this.group(conversation.owner);
    const client = this.client(conversation.owner);
    const current = await client.sessions.getSession(conversation.ba_id);
    const legacyPath = current.chat_group_id !== groupId ? current.workspace_path ?? null : null;
    if (current.chat_group_id !== groupId) {
      // BA rejects rebinding a running session. Keep observing it and retry once idle.
      if (current.status === 'running') return false;
      await client.sessions.updateSession(conversation.ba_id, { chat_group_id: groupId });
    }
    if (!this.store.conversation(conversation.id)) throw new Error('助手已重置');
    this.store.run('INSERT OR REPLACE INTO workspace_bindings(conversation_id,group_id,legacy_path) VALUES(?,?,?)', conversation.id, groupId, legacyPath);
    return true;
  }
  workspaceContext(conversation: ConversationRow) {
    const binding = this.store.get<{ group_id: string; legacy_path: string | null }>('SELECT group_id,legacy_path FROM workspace_bindings WHERE conversation_id=?', conversation.id);
    if (!binding) return '';
    return `\n内部工作空间信息：主助手和该用户的所有任务共用 /root/Groups/${binding.group_id}。使用任务专属文件名或子目录，避免覆盖其他任务文件。${binding.legacy_path ? `本对话历史文件仍保留在 ${binding.legacy_path}；引用旧文件时使用该绝对路径，按需复制到共享目录，不要假定历史相对路径仍基于当前 CWD。` : ''}`;
  }
  async connect(conversationId: string) {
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
      const groupId = await this.group(conversation.owner);
      const prepared = await this.prepareSolution(client);
      try {
        const created = await client.sessions.createSessionWithRequest({
          intent: `personal-agent:${conversation.id} ${conversation.title}`,
          ...this.settings(conversation),
          session_solution_asset_id: prepared.asset_id,
          chat_group_id: groupId,
          runtime_type: 'sandbox',
        });
        if (!this.store.conversation(conversationId)) {
          await client.json('POST', `/api/sessions/${encodeURIComponent(created.session_id)}/stop`).catch(() => undefined);
          throw new Error('助手已重置');
        }
        // Persist before connecting, so a failed socket handshake doesn't create another session.
        this.store.run('UPDATE conversations SET ba_id=? WHERE id=?', created.session_id, conversation.id);
        this.store.run('INSERT OR REPLACE INTO workspace_bindings(conversation_id,group_id,legacy_path) VALUES(?,?,NULL)', conversation.id, groupId);
      } finally {
        await client.json('DELETE', `/api/session-assets/solutions/${encodeURIComponent(prepared.asset_id)}`).catch(() => undefined);
      }
      const current = this.store.conversation(conversationId);
      if (!current) throw new Error('助手已重置');
      conversation = current;
    }
    if (!this.store.conversation(conversationId)) throw new Error('助手已重置');
    await this.ensureWorkspace(conversation);
    if (!this.store.conversation(conversationId)) throw new Error('助手已重置');
    const session = await client.hub.connect(conversation.ba_id!, { setup: s => this.observe(conversation, s) });
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    await this.ensureConfiguration(conversation);
    if (!this.store.conversation(conversationId)) { session.dispose(); throw new Error('助手已重置'); }
    return session;
  }
  private solutionFiles() {
    const files: { path: string; content: string }[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(resolve('solution', directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) files.push({ path, content: readFileSync(resolve('solution', path), 'utf8') });
        else throw new Error(`方案不支持符号链接：${path}`);
      }
    };
    visit('');
    return files;
  }
  private prepareSolution(client: BladeClient) {
    return client.json<{ asset_id: string }>('POST', '/api/session-assets/solutions', { files: this.solutionFiles() });
  }
  private settings(conversation: ConversationRow) {
    return {
      biz_role_id: conversation.task_id ? 'worker' : 'main',
      memory_enabled: false,
      skip_confirmations: true,
      disable_tools: DISABLED_TOOLS,
      mcp_sources: [{ id: 'personal-assistant', url: `${this.config.mcpUrl}/api/mcp`, bearer_token: this.store.decrypt(conversation.capability), exposure: 'eager' as const, include_tools: conversation.task_id ? ['send_user_message'] : ['send_user_message', 'delegate_task', 'append_task', 'stop_task'] }],
    };
  }
  configurationVersion(conversation: ConversationRow) {
    // Change the release ID for an intentional rollback: BA rejects superseded version IDs.
    const settings = this.settings(conversation);
    return `pa-20261012-1-${hash(JSON.stringify({ files: this.solutionFiles(), ...settings })).slice(0, 32)}`;
  }
  needsConfigurationSync(conversationId: string) { return !this.configured.has(conversationId); }
  ensureConfiguration(conversation: ConversationRow): Promise<boolean> {
    if (this.configured.has(conversation.id)) return Promise.resolve(true);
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
    let version: string | undefined;
    let phase = 'version';
    try {
      version = this.configurationVersion(conversation);
      phase = 'query';
      const current = await client.sessions.getSessionConfiguration(conversation.ba_id);
      if (current.version !== version) {
        // This is only an optimization. PATCH atomically rejects running/compacting/handoff races.
        phase = 'read-status';
        if ((await client.sessions.getSession(conversation.ba_id)).status === 'running') return false;
        phase = 'prepare-solution';
        const prepared = await this.prepareSolution(client);
        try {
          const request: UpdateSessionConfigurationRequest = {
            ...this.settings(conversation), version, expected_revision: current.revision,
            session_solution_asset_id: prepared.asset_id,
          };
          phase = 'apply';
          const applied = await client.sessions.updateSessionConfiguration(conversation.ba_id, request);
          if (applied.version !== version) throw new Error('BA 未确认目标配置版本');
        } finally {
          await client.json('DELETE', `/api/session-assets/solutions/${encodeURIComponent(prepared.asset_id)}`).catch(() => undefined);
        }
      }
      if (!this.store.conversation(conversation.id)) return false;
      this.configured.add(conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'configuration_applied', { version }, `configuration:${version}`);
      return true;
    } catch (error) {
      if (this.store.conversation(conversation.id)) {
        // Never persist remote error bodies: MCP validation errors may echo credentials.
        const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : null;
        this.store.debug(conversation.owner, conversation.id, 'configuration_error', {
          version, phase, status, message: '会话配置同步未确认，保留原配置与待发送指令，稍后重新查询并重试',
        }, `configuration-error:${version}:${phase}:${status}`);
      }
      return false;
    }
  }
  async retire(conversation: ConversationRow) {
    const connected = this.sessions.get(conversation.id);
    this.sessions.delete(conversation.id);
    this.configured.delete(conversation.id);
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
  async file(conversation: ConversationRow, path: string) {
    if (!conversation.ba_id) throw new Error('执行会话尚未创建');
    const response = await this.client(conversation.owner).fetch('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id)}/files/${encodeURIComponent(path)}`);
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
    const result = await this.client(conversation.owner).sessions.uploadFiles(conversation.ba_id!, 'uploads', [new File([new Uint8Array(this.store.fileBytes(fileId))], name, { type: file.mime })]);
    if (result.failed.length || !result.uploaded.length) throw new Error('附件传给执行会话失败');
    // Fresh names are returned relative to the upload directory; deduplicated
    // names may already be workspace-relative or absolute.
    const uploaded = result.results[0]?.path ?? name;
    return uploaded.startsWith('/') || uploaded.startsWith('uploads/') ? uploaded : `uploads/${uploaded}`;
  }
  finalResult(session: AgentSession) {
    const last = [...session.getState().messages].reverse().find(m => m.role === 'assistant');
    return last ? getTextContent(last.content).slice(0, 16000) : '';
  }
  dispose() { for (const client of this.clients.values()) { client.hub.disposeAll(); client.socket().disconnect(); } this.clients.clear(); this.sessions.clear(); this.configured.clear(); }
}
