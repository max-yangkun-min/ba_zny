import { Proactive } from './proactive.js';
import { DisplayCoordinator } from './display.js';
import { Goals, ACTION_ID_HINT } from './goals.js';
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
import { QuestionBridge } from './questions.js';

/** Replace push URLs inside a tool result before it is written to the trail.
 *
 * A push address is a bearer credential: push_tokens keeps it encrypted, so
 * storing the same URL in the plaintext debug table would let a database copy
 * without the key post events as the user. The model still gets the real
 * result; only the stored copy loses the URL. */
const PUSH_TOOLS = new Set(['list_push_endpoints', 'create_push_endpoint']);
const REDACTED_URL = '[推送地址见设置-推送]';
export function redactPushUrls(name: string, result: unknown): unknown {
  if (!PUSH_TOOLS.has(name.replace(/^mcp_[^_]+__/, '')) || result === undefined || result === null) return result;
  // A tool result carries the same payload twice: structured content, and a JSON
  // string in content[].text. Walking objects alone would leave the string copy
  // — the one the trail actually keeps — untouched, so both are walked.
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') return JSON.stringify(walk(parsed));
      } catch { /* not JSON: leave it as text */ }
      return value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === 'url' && typeof item === 'string' && item ? REDACTED_URL : walk(item)]));
  };
  return walk(result);
}

export class Engine {
  readonly questions: QuestionBridge;
  readonly schedules: Schedules;
  readonly goals: Goals;
  readonly proactive: Proactive;
  readonly display: DisplayCoordinator;
  readonly blade: BladeRuntime;
  readonly delegation: DelegationPort;
  readonly modelSettings: ModelSettingsService;
  readonly email: EmailService;
  readonly profiles: ProfileService;
  private activities = new Map<string, AssistantActivity>();
  // Bridge accepted main input to its first authoritative execution snapshot.
  private startingInputs = new Map<string, string>();
  snapshot(owner: string) {
    const snapshot = this.store.snapshot(owner);
    snapshot.conversations = snapshot.conversations.map(c => ({ ...c, activity: this.activities.get(c.id), configurationError: this.blade.configurationError(c.id) }));
    return snapshot;
  }
  prepareMain(owner: string) {
    if (this.closed || this.resetting.has(owner)) return;
    const main = this.store.main(owner);
    const work = this.blade.connect(main.id).catch(error => {
      console.error('PA main preparation failed:', this.safeError(error));
    }).finally(() => { this.inFlight.delete(work); });
    this.inFlight.add(work);
  }
  private busy = new Set<string>();
  private inFlight = new Set<Promise<unknown>>();
  private resetting = new Set<string>();
  isResetting(owner: string) { return this.resetting.has(owner); }
  async reset(owner: string) {
    this.resetting.add(owner);
    const conversations = this.store.all<ConversationRow>('SELECT * FROM conversations WHERE owner=?', owner);
    let cleared = false;
    try {
      const main = await this.store.reset(owner);
      cleared = true;
      for (const conversation of conversations) {
        this.observations.get(conversation.id)?.dispose();
        this.activities.delete(conversation.id);
        this.startingInputs.delete(conversation.id);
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
  private observations = new Map<string, { flush: () => void; dispose: () => void }>();
  private syncTimers = new Map<string, NodeJS.Timeout>();
  constructor(readonly store: Store, readonly config: Config) {
    this.goals = new Goals(store);
    this.proactive = new Proactive(store, this.goals);
    this.questions = new QuestionBridge(this);
    this.display = new DisplayCoordinator(this);
    this.blade = new BladeRuntime(store, config, (c, s) => this.observe(c, s), c => conversationTools(this, c));
    this.modelSettings = new ModelSettingsService(store, this.blade);
    this.profiles = new ProfileService(store, this.blade);
    this.email = new EmailService(store, fetch, Date.now, owner => this.profiles.refresh(owner));
    this.delegation = new NaiveDelegation(store, () => this.wake(), this.goals);
    this.schedules = new Schedules(store, (owner,script,cwd) => this.blade.client(owner).sandbox.execute({ script,cwd }), this.delegation);
  }
  start() { this.timer = setInterval(() => { this.wake(); void this.schedules.tick().catch(error => console.error(this.safeError(error))); }, 3000); this.wake(); }
  wake() {
    if (this.closed) return;
    this.deliverPushes();
    for (const user of this.store.all<{ id: string }>('SELECT id FROM users')) if (!this.resetting.has(user.id)) {
      try { this.display.tick(user.id); this.proactive.tick(user.id); }
      catch (error) { console.error('PA background preparation failed:', this.safeError(error)); }
    }
    const conversations = this.store.all<ConversationRow>(`SELECT c.* FROM conversations c WHERE
      (c.ba_id IS NOT NULL AND c.status IN ('running','waiting_for_input'))
      UNION SELECT c.* FROM commands q JOIN conversations c ON c.id=q.conversation_id WHERE q.status IN ('pending','uncertain')
      UNION SELECT c.* FROM tasks t JOIN conversations c ON c.task_id=t.id WHERE t.status IN ('running','waiting','stopping')
      UNION SELECT c.* FROM proactive_state p JOIN conversations c ON c.id=p.conversation_id WHERE p.command_id IS NOT NULL`);
    const selected = new Set(conversations.map(c => c.id));
    for (const main of this.store.all<ConversationRow>("SELECT * FROM conversations WHERE role='main' AND ba_id IS NOT NULL")) {
      if (this.blade.needsConfigurationSync(main.id) && !selected.has(main.id)) conversations.push(main);
    }
    for (const conversation of conversations) if (!this.resetting.has(conversation.owner) && !this.busy.has(conversation.id)) {
      this.busy.add(conversation.id);
      const work = this.process(conversation).catch(error => {
        if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'connection_error', { message: this.safeError(error) }, 'connection_error');
      }).finally(() => { this.busy.delete(conversation.id); this.inFlight.delete(work); });
      this.inFlight.add(work);
    }
  }
  private deliverPushes() {
    if (this.closed) return;
    for (const owner of this.store.pushOwners()) {
      if (this.resetting.has(owner)) continue;
      const pending = this.store.pendingPushes(owner);
      if (!pending.length) continue;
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
  async drain() {
    this.closed = true;
    clearInterval(this.timer);
    for (const timer of this.syncTimers.values()) clearTimeout(timer);
    await Promise.allSettled([...this.inFlight]);
  }
  private async process(conversation: ConversationRow) {
    if (conversation.role === 'proactive') {
      this.proactive.cancelPending(conversation);
      if (!this.store.get('SELECT owner FROM proactive_state WHERE conversation_id=? AND command_id IS NOT NULL', conversation.id)) return;
    }
    let task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
    if (task?.status === 'stopping') {
      if (conversation.ba_id) {
        const session = await this.blade.connect(conversation.id);
        const state = session.getState();
        for (const item of state.queue.items) if (item.status === 'pending') {
          const cancelled = await session.cancelQueuedMessage(item.id, item.version); if (!cancelled.ok) throw new Error('停止待执行输入失败');
        }
        if (state.isStreaming || state.status === 'running' || state.status === 'waiting_for_input') await session.stop();
        this.releaseConversation(conversation, session);
      }
      if (!this.store.conversation(conversation.id)) return;
      this.store.run("UPDATE commands SET status='cancelled' WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id);
      this.store.transaction(() => {
        this.store.setTask(conversation.owner, task!.id, 'stopped');
        const generation = this.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE id=?', task!.id)!.generation;
        this.goals.finishActionTask(conversation.owner, task!.id, generation, '执行已停止，未形成最终结果。', 'stopped');
      });
      this.questions.closeConversation(conversation.id);
      this.blade.releaseProvider(conversation.id);
      this.store.run("UPDATE conversations SET status='interrupted' WHERE id=?", conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'stopped', { taskId: task.id }); return;
    }
    if (task?.status === 'stopped') { this.questions.closeConversation(conversation.id); this.blade.releaseProvider(conversation.id); return; }
    const session = await this.blade.connect(conversation.id);
    const current = this.store.conversation(conversation.id); if (!current) return;
    conversation = current;
    if (!this.store.conversation(conversation.id)) return;
    const configurationReady = await this.blade.ensureConfiguration(conversation);
    this.questions.sync(conversation, session);
    const commands = this.store.all<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain') ORDER BY created_at,rowid", conversation.id);
    for (const command of commands) {
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      if (command.kind === 'answer') {
        await this.questions.deliver(command, session);
        continue;
      }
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
      const referenced = payload.replyTo ? this.store.messageText(command.owner, payload.replyTo) : undefined;
      const content = `${payload.content}${referenced !== undefined ? `\n引用的用户时间线消息：\n${referenced}` : ''}${paths.length ? `\n用户附件（委派或追加任务时可用 attachments 转交 fileId）：\n${JSON.stringify(paths)}` : ''}`;
      const modelOptions = await this.modelSettings.sendOptions(command.owner);
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      if (!await this.blade.ensureConfiguration(conversation)) break;
      if (waitingForUser()) continue;
      try {
        payload.prepared = session.prepareSend(content, { mode: 'executing', queueWhenRunning: false, ...(conversation.task_id ? { headless: true } : {}), ...modelOptions, ...(payload.contextAttachments ? { contextAttachments: payload.contextAttachments } : {}) });
      } catch (error) {
        if (command.kind !== 'result') throw error;
        const message = `内部回执未发送：${this.safeError(error)}`;
        this.store.run("UPDATE commands SET status='failed',error=? WHERE id=?", message, command.id);
        this.store.debug(command.owner, conversation.id, 'error', { message, commandId: command.id });
        continue;
      }
      this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
      await this.deliverPrepared(command, session, payload.prepared);
    }
    await this.reconcile(conversation, session);
  }
  private async deliverPrepared(command: CommandRow, session: AgentSession, request: PreparedSend) {
    const source = this.store.conversation(command.conversation_id);
    if (source?.role === 'proactive') {
      this.proactive.cancelPending(source);
      if (this.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command.id)?.status === 'cancelled') return;
    }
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
    const conversation = this.store.conversation(command.conversation_id)!;
    const state = session.getState();
    if (conversation.role === 'main' && !state.isStreaming && state.status !== 'running' &&
        !state.messages.some(message => message.client_request_id === request.requestId)) {
      this.startingInputs.set(conversation.id, request.requestId);
    }
    // Publish the handoff before delivery=sent removes the UI's sending indicator.
    this.observations.get(conversation.id)?.flush();
    this.markSent(command);
    const queue = session.getState().queue;
    if (command.kind !== 'result' && queue.paused && receipt.queueStatus === 'pending') {
      const resumed = await session.resumeQueue();
      if (!resumed.ok) throw new Error(resumed.message ?? '等待队列暂未恢复');
    }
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
    this.observations.get(conversation.id)?.dispose();
    // SDK messages are immutable. Do not serialize/read unchanged history on each token.
    const persisted = new WeakSet<ReturnType<AgentSession['getState']>['messages'][number]>();
    let status = conversation.status; let error = conversation.error;
    const flush = () => {
      if (this.closed || !this.store.conversation(conversation.id)) return;
      const state = session.getState();
      const startingInput = this.startingInputs.get(conversation.id);
      if (startingInput && (state.isStreaming || state.status === 'running' ||
          state.messages.some(message => message.client_request_id === startingInput))) {
        this.startingInputs.delete(conversation.id);
      }
      const starting = this.startingInputs.has(conversation.id);
      const activity = starting && state.connection === 'connected' && !state.queue.paused
        ? { phase: 'working' as const, description: '正在准备处理', animation: 'thinking' as const }
        : describeActivity(state);
      const previous = this.activities.get(conversation.id);
      let changed = false;
      if (!previous || previous.phase !== activity.phase || previous.description !== activity.description || previous.detail !== activity.detail || previous.animation !== activity.animation) {
        this.activities.set(conversation.id, { ...activity, updatedAt: Date.now() });
        if (conversation.task_id && previous && activity.detail && previous.detail !== activity.detail) {
          this.store.run("UPDATE tasks SET updated_at=? WHERE owner=? AND id=? AND status='running'", new Date().toISOString(), conversation.owner, conversation.task_id);
        }
        changed = true;
      }
      const nextStatus = state.isStreaming ? 'running' : state.status ?? 'created';
      if (status !== nextStatus || error !== state.errorMessage) {
        this.store.run('UPDATE conversations SET status=?,error=? WHERE id=?', nextStatus, state.errorMessage, conversation.id);
        status = nextStatus; error = state.errorMessage; changed = true;
      }
      if (conversation.role === 'display') return;
      this.questions.sync(conversation, session);
      if (changed) this.store.event(conversation.owner);
      const messages = state.messages.filter(message => message.entry_id && !persisted.has(message));
      this.store.debugMessages(conversation.owner, conversation.id, messages.map(message => ({
        identity: message.entry_id!, kind: message.role,
        data: {
          content: message.content, status: message.status, contextAttachments: message.context_attachments,
          tools: message.tool_calls?.map(tool => ({ id: tool.id, name: tool.name, arguments: tool.arguments, result: redactPushUrls(tool.name, tool.result), status: tool.status })),
        },
      })));
      for (const message of messages) persisted.add(message);
    };
    const update = () => {
      if (this.syncTimers.has(conversation.id) || this.closed) return;
      this.syncTimers.set(conversation.id, setTimeout(() => {
        this.syncTimers.delete(conversation.id);
        flush();
        if (conversation.task_id && !this.busy.has(conversation.id) && !session.getState().isStreaming) this.wake();
      }, 500));
    };
    const unsubscribe = session.subscribe(update);
    const offEnd = session.on('chatEnd', () => { this.startingInputs.delete(conversation.id); update(); });
    const offError = session.on('error', error => { if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'error', { message: this.safeError(new Error(error.message)) }); });
    this.observations.set(conversation.id, { flush, dispose: () => {
      clearTimeout(this.syncTimers.get(conversation.id)); this.syncTimers.delete(conversation.id);
      unsubscribe?.(); offEnd?.(); offError?.(); this.observations.delete(conversation.id);
    } });
    update();
  }
  private releaseConversation(conversation: ConversationRow, session: AgentSession) {
    const observer = this.observations.get(conversation.id);
    observer?.flush(); observer?.dispose();
    this.activities.delete(conversation.id);
    this.startingInputs.delete(conversation.id);
    this.blade.releaseSession(conversation.id, session);
  }
  private taskCommand(conversationId: string) {
    // An answer resumes its dispatched instruction, not a follow-up queued while waiting for the user.
    return this.store.get<CommandRow>(`SELECT c.* FROM commands c WHERE c.conversation_id=? AND (c.kind='instruction' OR
      (c.kind='answer' AND json_extract(c.payload,'$.instructionId')=(SELECT i.id FROM commands i WHERE i.conversation_id=c.conversation_id AND i.kind='instruction' ORDER BY i.rowid DESC LIMIT 1)))
      ORDER BY c.rowid DESC LIMIT 1`, conversationId);
  }
  private async reconcile(conversation: ConversationRow, session: AgentSession) {
    if (conversation.role === 'proactive') {
      if (await this.proactive.settle(conversation, session)) this.releaseConversation(conversation, session);
      return;
    }
    if (!conversation.task_id || !this.store.conversation(conversation.id)) return;
    const currentTask = this.store.task(conversation.owner, conversation.task_id);
    if (!currentTask || currentTask.status === 'stopping' || currentTask.status === 'stopped') return;
    const initial = session.getState();
    if (initial.isStreaming || !['completed', 'failed', 'interrupted', 'waiting_for_input'].includes(initial.status ?? '')) return;
    if (!initial.lastRun) return;
    const instruction = this.taskCommand(conversation.id);
    const payload = instruction ? JSON.parse(instruction.payload) as { prepared?: PreparedSend } : undefined;
    if (!instruction || instruction.status !== 'sent') return;
    if (initial.queue.items.some(i => i.status === 'pending' || i.status === 'delivering' || i.status === 'claimed') ||
        this.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id)!.n) return;
    let executionId: string | null | undefined;
    if (instruction.kind === 'answer') {
      executionId = await this.questions.executionId(instruction);
    } else {
      if (!payload?.prepared) return;
      const delivery = await session.getDelivery(payload.prepared.requestId);
      if (delivery.status !== 'accepted' || delivery.queueStatus !== 'consumed') return;
      executionId = delivery.executionId;
    }
    if (!executionId) return;
    // Receipt lookup can overlap a stop, reset, new instruction or another answer.
    if (this.closed || !this.store.conversation(conversation.id)) return;
    const latest = this.taskCommand(conversation.id);
    if (latest?.id !== instruction.id) return;
    const task = this.store.task(conversation.owner, conversation.task_id)!;
    if (task.status === 'stopping' || task.status === 'stopped') return;
    const pending = this.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id)!.n;
    const state = session.getState();
    if (pending || state.isStreaming ||
        state.queue.items.some(i => i.status === 'pending' || i.status === 'delivering' || i.status === 'claimed')) return;
    const run = state.lastRun;
    if (!run || run.runId !== executionId) return;
    if (state.status === 'waiting_for_input') { if (task.status !== 'waiting') this.store.setTask(conversation.owner, task.id, 'waiting'); return; }
    const submitted = run.result && typeof run.result === 'object' ? run.result as { result?: unknown; err_msg?: unknown } : undefined;
    const result = typeof submitted?.result === 'string' ? submitted.result : '';
    const error = typeof submitted?.err_msg === 'string' && submitted.err_msg.trim()
      ? submitted.err_msg : state.status === 'failed' ? state.errorMessage || '任务执行失败'
      : typeof submitted?.err_msg !== 'string' || typeof submitted.result !== 'string' ? '任务未通过 submit_result 提交结果' : null;
    const status = state.status === 'completed' && run.status === 'completed' ? error ? 'failed' : 'succeeded'
      : state.status === 'failed' && run.status === 'failed' ? 'failed'
      : state.status === 'interrupted' && run.status === 'interrupted' ? 'stopped' : null;
    if (!status) return;
    if (task.status === status) { this.releaseConversation(conversation, session); return; }
    this.store.transaction(() => {
      this.store.setTask(conversation.owner, task.id, status, status === 'failed' ? error : null);
      const generations = this.store.get<{ generation: number; reported_generation: number }>('SELECT generation,reported_generation FROM tasks WHERE id=?', task.id)!;
      const actionLink = this.goals.finishActionTask(conversation.owner, task.id, generations.generation, result, status, status === 'failed' ? error : null);
      if (generations.generation > generations.reported_generation) {
        this.store.run('UPDATE tasks SET reported_generation=generation WHERE id=?', task.id);
        const statusLabel = status === 'succeeded' ? '已完成' : status === 'failed' ? '未完成' : '已停止';
        const published = this.store.all<{ id: string; content: string; attachments: string }>('SELECT id,content,attachments FROM messages WHERE owner=? AND source=? ORDER BY sequence', conversation.owner, conversation.id);
        const publications = published.map(message => ({ messageId: message.id, content: this.store.messageText(conversation.owner, message.id)!, attachments: JSON.parse(message.attachments) }));
        const fileRefs = this.store.all<{ data: string }>("SELECT data FROM debug WHERE owner=? AND conversation_id=? AND kind='published_message' ORDER BY id", conversation.owner, conversation.id).flatMap(row => JSON.parse(row.data).fileReferences ?? []);
        const files = fileRefs.map((file: { name: string; path: string; session_id: string }) => /[\\:]/.test(file.path) || file.path.replace(/^\//, '').split('/').some(part => !part || part === '.' || part === '..') ? { name: file.name } : file);
        const artifactNames = publications.flatMap(message => message.attachments.map((file: { name: string }) => file.name));
        for (const name of artifactNames) if (!files.some((file: { name: string }) => file.name === name)) files.push({ name });
        this.store.command(conversation.owner, this.store.main(conversation.owner).id, 'result', {
          content: `任务${statusLabel}`,
          contextAttachments: [{
            id: `${task.id}:${generations.generation}`, label: `${status === 'succeeded' ? '✓ ' : ''}${task.title}`,
            content: `状态：${statusLabel}\n\n${result || '暂无结果摘要'}${status === 'failed' && error ? `\n\n未完成原因：${error}` : ''}\n\n已发布消息：${published.length} 条${artifactNames.length ? `\n已发布文件：${artifactNames.join('、')}${files.length > 20 ? '\n其余文件请在用户时间线查看。' : ''}` : ''}${actionLink ? `\n\nactionId: ${actionLink.actionId}\n${ACTION_ID_HINT}\n本次执行结果已写回目标。请核对行动是否达成，并用 goal_action_resolve 提交业务结论；不重复转发已交付内容。` : ''}`,
            data: { taskId: task.id, status, error: status === 'failed' ? error : null, published: publications, artifacts: files, ...actionLink }, files: files.slice(0, 20),
          }],
        });
      }
    });
    this.releaseConversation(conversation, session);
    this.wake();
  }
  safeError(error: unknown) {
    const message = error instanceof Error ? error.message : '连接失败';
    return message.replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[凭据已隐藏]').slice(0, 500);
  }
  close() { this.closed = true; this.schedules.close(); clearInterval(this.timer); for (const observer of this.observations.values()) observer.dispose(); this.blade.dispose(); }
}
