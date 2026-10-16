import { Schedules } from "./schedules.js";
import type { AgentSession, PreparedSend, ContextAttachment } from '@blade-hq/agent-client';
import { planPushes } from './push-delivery.js';
import { conversationTools } from './tools.js';
import { BladeRuntime } from './blade.js';
import { Store, type ConversationRow, type CommandRow } from './store.js';
import { describeActivity } from './activity.js';
import type { AssistantActivity } from '../shared/types.js';
import type { Config } from './config.js';
import { NaiveDelegation, type DelegationPort } from './delegation.js';
import { ModelSettingsService } from './model-settings.js';
import { ProfileService } from './profile.js';
import { EmailService } from './email.js';

export class Engine {
  readonly schedules: Schedules;
  readonly blade: BladeRuntime;
  readonly delegation: DelegationPort;
  readonly modelSettings: ModelSettingsService;
  readonly email: EmailService;
  readonly profiles: ProfileService;
  private activities = new Map<string, AssistantActivity>();
  snapshot(owner: string) {
    const snapshot = this.store.snapshot(owner);
    snapshot.conversations = snapshot.conversations.map(c => ({ ...c, activity: this.activities.get(c.id), configurationError: this.blade.configurationError(c.id) }));
    return snapshot;
  }
  prepareMain(owner: string) {
    if (this.closed || this.resetting.has(owner)) return;
    const main = this.store.main(owner);
    // connect() shares its pending session with sends and repeated page loads.
    // Do not take the processing lock: a user send can wait on the same promise.
    const work = this.blade.connect(main.id).catch(error => {
      // A debug event would refresh snapshot and immediately retry preparation.
      console.error('PA main preparation failed:', this.safeError(error));
    }).finally(() => { this.inFlight.delete(work); });
    this.inFlight.add(work);
  }
  private busy = new Set<string>();
  /** Turns currently running, so shutdown can wait for them to finish. */
  private inFlight = new Set<Promise<unknown>>();
  private resetting = new Set<string>();
  isResetting(owner: string) { return this.resetting.has(owner); }
  async reset(owner: string) {
    this.resetting.add(owner);
    const conversations = this.store.all<ConversationRow>('SELECT * FROM conversations WHERE owner=?', owner);
    let cleared = false;
    try {
      // Revoking old identities first prevents in-flight callbacks from publishing again.
      const main = this.store.reset(owner);
      cleared = true;
      for (const conversation of conversations) {
        clearTimeout(this.syncTimers.get(conversation.id));
        this.syncTimers.delete(conversation.id); this.activities.delete(conversation.id);
      }
      const stopped = await Promise.allSettled(conversations.map(c => this.blade.retire(c)));
      for (const result of stopped) if (result.status === 'rejected') this.store.debug(owner, main.id, 'error', { message: `旧会话停止失败：${this.safeError(result.reason)}` });
      try { await this.blade.connect(main.id); }
      catch (error) {
        const message = `记录已清空，新会话创建失败，可发送消息重试：${this.safeError(error)}`;
        this.store.run("UPDATE conversations SET status='failed',error=? WHERE id=?", message, main.id);
        throw new Error(message);
      }
    } finally { this.resetting.delete(owner); this.store.event(owner, cleared ? 'reset' : 'state'); this.wake(); }
  }
  private timer?: NodeJS.Timeout;
  private closed = false;
  private syncTimers = new Map<string, NodeJS.Timeout>();
  constructor(readonly store: Store, readonly config: Config) {
    this.blade = new BladeRuntime(store, config, (c, s) => this.observe(c, s), c => conversationTools(this, c));
    this.modelSettings = new ModelSettingsService(store, this.blade);
    this.profiles = new ProfileService(store, this.blade);
    this.email = new EmailService(store, fetch, Date.now, owner => this.profiles.refresh(owner));
    this.delegation = new NaiveDelegation(store, () => this.wake());
    this.schedules = new Schedules(store, (owner,script,cwd) => this.blade.client(owner).sandbox.execute({ script,cwd }), this.delegation);
  }
  start() { this.timer = setInterval(() => { this.wake(); void this.schedules.tick().catch(error => console.error(this.safeError(error))); }, 3000); this.wake(); }
  wake() {
    if (this.closed) return;
    // Pushed events first: they carry their own owner, so they do not need the
    // conversation scan below.
    this.deliverPushes();
    const conversations = this.store.all<ConversationRow>(`SELECT c.* FROM conversations c WHERE
      (c.ba_id IS NOT NULL AND c.status IN ('running','waiting_for_input'))
      OR EXISTS(SELECT 1 FROM commands q WHERE q.conversation_id=c.id AND q.status IN ('pending','uncertain'))
      OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=c.task_id AND t.status IN ('running','waiting','stopping'))`);
    for (const main of this.store.all<ConversationRow>('SELECT * FROM conversations WHERE task_id IS NULL AND ba_id IS NOT NULL')) {
      if (this.blade.needsConfigurationSync(main.id) && !conversations.some(c => c.id === main.id)) conversations.push(main);
    }
    for (const conversation of conversations) if (!this.resetting.has(conversation.owner) && !this.busy.has(conversation.id)) {
      this.busy.add(conversation.id);
      const work = this.process(conversation).catch(error => {
        if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'connection_error', { message: this.safeError(error) }, 'connection_error');
      }).finally(() => { this.busy.delete(conversation.id); this.inFlight.delete(work); });
      this.inFlight.add(work);
    }
  }
  /** Hand each owner's pending pushed events to their assistant.
   *
   * Runs after a push and on the regular poll. The planner waits at least two
   * seconds from the first stored event before enqueuing its source batch.
   */
  private deliverPushes() {
    // The wake loop can fire once more while shutdown is in progress; the store
    // may already be closed by then, so this has to be a no-op rather than a
    // best-effort write.
    if (this.closed) return;
    for (const owner of this.store.pushOwners()) {
      if (this.resetting.has(owner)) continue;
      const pending = this.store.pendingPushes(owner);
      if (!pending.length) continue;
      // The main conversation is created on demand, so an owner who has only
      // ever pushed still gets one to deliver into.
      const conversationId = this.store.main(owner).id;
      for (const turn of planPushes(owner, conversationId, pending)) {
        if (!this.store.conversation(conversationId)) continue;
        this.store.transaction(() => {
          this.store.markPushesRouted(turn.eventIds, turn.batchKey, `外部推送：${turn.source}`);
          this.store.command(owner, conversationId, 'instruction', { content: turn.notice, pushSource: turn.source, contextAttachments: turn.contextAttachments });
        });
        this.store.event(owner, 'channel');
        this.store.debug(owner, conversationId, 'push_received', {
          source: turn.source, eventIds: turn.eventIds,
        }, `push:${turn.batchKey}`);
      }
    }
  }
  /** Stop accepting new work and let the running turns finish.
   *
   * `process()` is fire-and-forget, so without waiting here a turn still holding
   * a session would write to a store that has already been closed.
   */
  async drain() {
    this.closed = true;
    clearInterval(this.timer);
    for (const timer of this.syncTimers.values()) clearTimeout(timer);
    await Promise.allSettled([...this.inFlight]);
  }
  private async process(conversation: ConversationRow) {
    let task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
    if (task?.status === 'stopping') {
      if (conversation.ba_id) {
        const session = await this.blade.connect(conversation.id);
        const state = session.getState();
        for (const item of state.queue.items) if (item.status === 'pending') {
          const cancelled = await session.cancelQueuedMessage(item.id, item.version); if (!cancelled.ok) throw new Error('停止待执行输入失败');
        }
        if (state.isStreaming || state.status === 'running' || state.status === 'waiting_for_input') await session.stop();
      }
      if (!this.store.conversation(conversation.id)) return;
      this.store.run("UPDATE commands SET status='cancelled' WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id);
      this.store.setTask(conversation.owner, task.id, 'stopped');
      this.blade.releaseProvider(conversation.id);
      this.store.run("UPDATE conversations SET status='interrupted' WHERE id=?", conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'stopped', { taskId: task.id }); return;
    }
    if (task?.status === 'stopped') { this.blade.releaseProvider(conversation.id); return; }
    const session = await this.blade.connect(conversation.id);
    const current = this.store.conversation(conversation.id); if (!current) return;
    conversation = current;
    if (!this.store.conversation(conversation.id)) return;
    const configurationReady = await this.blade.ensureConfiguration(conversation);
    const commands = this.store.all<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain') ORDER BY created_at,rowid", conversation.id);
    for (const command of commands) {
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      // BA treats ordinary text as the answer to a pending question. Only an
      // actual user reply may resume it; keep internal events and receipts queued.
      const waitingForUser = () => command.kind !== 'user' && session.getState().status === 'waiting_for_input';
      if (waitingForUser()) continue;
      const payload = JSON.parse(command.payload) as { content: string; contextAttachments?: ContextAttachment[]; messageId?: string; attachments?: string[]; replyTo?: string; prepared?: PreparedSend };
      if (!configurationReady) break;
      if (payload.prepared) {
        await this.deliverPrepared(command, session, payload.prepared);
        continue;
      }
      const paths: { fileId: string; name: string; path: string }[] = [];
      for (const fileId of payload.attachments ?? []) paths.push({ fileId, name: this.store.file(conversation.owner, fileId)!.name, path: await this.blade.upload(conversation, fileId) });
      if (!this.store.conversation(conversation.id)) return;
      const referenced = payload.replyTo ? this.store.message(command.owner, payload.replyTo) : null;
      const content = `${payload.content}${referenced ? `\n引用的用户时间线消息：\n${referenced.content}` : ''}${paths.length ? `\n用户附件（委派或追加任务时可用 attachments 转交 fileId）：\n${JSON.stringify(paths)}` : ''}`;
      const modelOptions = await this.modelSettings.sendOptions(command.owner);
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      // Rules may have changed while model options or uploads were loading.
      if (!await this.blade.ensureConfiguration(conversation)) break;
      if (waitingForUser()) continue;
      try {
        payload.prepared = session.prepareSend(content, { mode: 'executing', ...modelOptions, ...(payload.contextAttachments ? { contextAttachments: payload.contextAttachments } : {}) });
      } catch (error) {
        if (command.kind !== 'result') throw error;
        // No network submission happened: this is a definite validation failure,
        // not an uncertain delivery. Preserve the full receipt without truncation.
        const message = `内部回执未发送：${this.safeError(error)}`;
        this.store.run("UPDATE commands SET status='failed',error=? WHERE id=?", message, command.id);
        this.store.debug(command.owner, conversation.id, 'error', { message, commandId: command.id });
        continue;
      }
      // Commit the immutable SDK request before any network submission.
      this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
      await this.deliverPrepared(command, session, payload.prepared);
    }
    this.reconcile(conversation, session);
  }
  private async deliverPrepared(command: CommandRow, session: AgentSession, request: PreparedSend) {
    this.store.run("UPDATE commands SET status='uncertain',error=NULL WHERE id=?", command.id);
    const receipt = await session.sendPrepared(request);
    if (!this.store.conversation(command.conversation_id)) return;
    if (receipt.status !== 'accepted') {
      this.store.run("UPDATE commands SET status='uncertain',error=? WHERE id=?", receipt.message ?? null, command.id);
      const payload = JSON.parse(command.payload);
      if (payload.messageId) this.store.run("UPDATE messages SET delivery='uncertain' WHERE id=?", payload.messageId);
      this.store.event(command.owner);
      throw new Error(receipt.message ?? '消息接收结果待确认，将使用同一请求 ID 重试');
    }
    // Acceptance is durable even if resuming execution fails afterward.
    this.markSent(command);
    const queue = session.getState().queue;
    if (command.kind !== 'result' && queue.paused && receipt.queueStatus === 'pending') {
      const resumed = await session.resumeQueue();
      if (!resumed.ok) throw new Error(resumed.message ?? '等待队列暂未恢复');
    }
    const conversation = this.store.conversation(command.conversation_id);
    if (conversation?.task_id) this.store.setTask(command.owner, conversation.task_id, 'running');
  }
  private markSent(command: CommandRow) {
    if (!this.store.conversation(command.conversation_id)) return;
    this.store.run("UPDATE commands SET status='sent',error=NULL WHERE id=?", command.id);
    const payload = JSON.parse(command.payload);
    if (payload.messageId) this.store.run("UPDATE messages SET delivery='sent' WHERE id=?", payload.messageId);
    this.store.event(command.owner);
  }
  private observe(conversation: ConversationRow, session: AgentSession) {
    const update = () => {
      if (!this.store.conversation(conversation.id)) return;
      if (this.syncTimers.has(conversation.id) || this.closed) return;
      this.syncTimers.set(conversation.id, setTimeout(() => {
        if (!this.store.conversation(conversation.id)) return;
        this.syncTimers.delete(conversation.id);
        const state = session.getState();
        const activity = describeActivity(state);
        const previous = this.activities.get(conversation.id);
        if (!previous || previous.phase !== activity.phase || previous.description !== activity.description || previous.detail !== activity.detail || previous.animation !== activity.animation) {
          this.activities.set(conversation.id, { ...activity, updatedAt: Date.now() });
          if (conversation.task_id && previous && activity.detail && previous.detail !== activity.detail) {
            this.store.run("UPDATE tasks SET updated_at=? WHERE owner=? AND id=? AND status='running'", new Date().toISOString(), conversation.owner, conversation.task_id);
          }
          this.store.event(conversation.owner);
        }
        this.store.run('UPDATE conversations SET status=?,error=? WHERE id=?', state.isStreaming ? 'running' : state.status ?? 'created', state.errorMessage, conversation.id);
        // Whitelist observable fields: raw reasoning, credentials and transport metadata aren't persisted.
        for (const message of state.messages) {
          if (!message.entry_id) continue;
          this.store.debug(conversation.owner, conversation.id, message.role, {
            content: message.content, status: message.status, contextAttachments: message.context_attachments,
            tools: message.tool_calls?.map(tool => ({ id: tool.id, name: tool.name, arguments: tool.arguments, result: tool.result, status: tool.status })),
          }, message.entry_id);
        }
        this.reconcile(conversation, session);
      }, 500));
    };
    session.subscribe(update);
    session.on('chatEnd', update);
    session.on('error', error => { if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'error', { message: this.safeError(new Error(error.message)) }); });
    update();
  }
  private reconcile(conversation: ConversationRow, session: AgentSession) {
    if (!conversation.task_id || !this.store.conversation(conversation.id)) return;
    const task = this.store.task(conversation.owner, conversation.task_id)!;
    if (task.status === 'stopping' || task.status === 'stopped') return;
    const pending = this.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id)!.n;
    const state = session.getState();
    if (pending || state.queue.items.some(i => i.status === 'pending' || i.status === 'delivering' || i.status === 'claimed')) return;
    // send() acknowledges acceptance before the new turn appears in the SDK
    // projection. A completed snapshot from the previous generation is not a
    // completion receipt for the just-accepted instruction.
    const instruction = this.store.get<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND kind='instruction' ORDER BY rowid DESC LIMIT 1", conversation.id);
    if (instruction) {
      const payload = JSON.parse(instruction.payload) as { prepared?: PreparedSend };
      const inputIndex = state.messages.findLastIndex(m => m.role === 'user' && !!payload.prepared && m.client_request_id === payload.prepared.requestId);
      if (inputIndex < 0) return;
      const replies = state.messages.slice(inputIndex + 1).filter(m => m.role === 'assistant');
      if (state.status === 'completed' && (!replies.length || replies.some(m => m.tool_calls?.some(t => t.status === 'pending' || t.status === 'awaiting_answer')))) return;
    }
    if (state.status === 'waiting_for_input') { if (task.status !== 'waiting') this.store.setTask(conversation.owner, task.id, 'waiting'); return; }
    const status = state.status === 'completed' ? 'succeeded' : state.status === 'failed' ? 'failed' : state.status === 'interrupted' ? 'stopped' : null;
    if (!status || state.isStreaming) return;
    if (task.status === status) { this.blade.releaseProvider(conversation.id); return; }
    this.store.transaction(() => {
      this.store.setTask(conversation.owner, task.id, status, status === 'failed' ? state.errorMessage : null);
      const generations = this.store.get<{ generation: number; reported_generation: number }>('SELECT generation,reported_generation FROM tasks WHERE id=?', task.id)!;
      if (generations.generation > generations.reported_generation) {
        this.store.run('UPDATE tasks SET reported_generation=generation WHERE id=?', task.id);
        const statusLabel = status === 'succeeded' ? '已完成' : status === 'failed' ? '未完成' : '已停止';
        const result = this.blade.finalResult(session, true);
        const error = status === 'failed' ? state.errorMessage : null;
        const published = this.store.all<{ id: string; content: string; attachments: string }>('SELECT id,content,attachments FROM messages WHERE owner=? AND source=? ORDER BY sequence', conversation.owner, conversation.id);
        const publications = published.map(message => ({ messageId: message.id, content: message.content, attachments: JSON.parse(message.attachments) }));
        const fileRefs = this.store.all<{ data: string }>("SELECT data FROM debug WHERE owner=? AND conversation_id=? AND kind='published_message' ORDER BY id", conversation.owner, conversation.id).flatMap(row => JSON.parse(row.data).fileReferences ?? []);
        const files = fileRefs.map((file: { name: string; path: string; session_id: string }) => /[\\:]/.test(file.path) || file.path.replace(/^\//, '').split('/').some(part => !part || part === '.' || part === '..') ? { name: file.name } : file);
        const artifactNames = publications.flatMap(message => message.attachments.map((file: { name: string }) => file.name));
        for (const name of artifactNames) if (!files.some((file: { name: string }) => file.name === name)) files.push({ name });
        this.store.command(conversation.owner, this.store.main(conversation.owner).id, 'result', {
          content: `任务${statusLabel}`,
          contextAttachments: [{
            id: `${task.id}:${generations.generation}`, label: `${status === 'succeeded' ? '✓ ' : ''}${task.title}`,
            content: `状态：${statusLabel}\n\n${result || error || '暂无结果摘要'}\n\n已发布消息：${published.length} 条${artifactNames.length ? `\n已发布文件：${artifactNames.join('、')}${files.length > 20 ? '\n其余文件请在用户时间线查看。' : ''}` : ''}`,
            data: { taskId: task.id, status, error, published: publications, artifacts: files }, files: files.slice(0, 20),
          }],
        });
      }
    });
    this.blade.releaseProvider(conversation.id);
    this.wake();
  }
  safeError(error: unknown) {
    const message = error instanceof Error ? error.message : '连接失败';
    return message.replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[凭据已隐藏]').slice(0, 500);
  }
  close() { this.closed = true; this.schedules.close(); clearInterval(this.timer); for (const timer of this.syncTimers.values()) clearTimeout(timer); this.blade.dispose(); }
}
