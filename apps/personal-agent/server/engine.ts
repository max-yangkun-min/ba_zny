import { memoryContext } from './memory.js';
import { PUSH_TITLE_PROMPT, TITLE_PROMPT } from './title-prompt.js';
import { captureConnectorRecovery, reconcileConnectorRecoveries } from './connector-recovery.js';
import type { LedgerEntry } from './ledger.js';
import { Proactive } from './proactive.js';
import { Goals, ACTION_ID_HINT } from './goals.js';
import { Schedules } from "./schedules.js";
import type { AgentSession, PreparedSend, ContextAttachment } from '@blade-hq/agent-client';
import { planPushes, pushTitleInput } from './push-delivery.js';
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
import { z } from 'zod';
import { redactPushUrls } from './tool-results.js';

const activityTitle = z.object({ title: z.string().trim().min(1).max(120), showInActivities: z.boolean() });
const COMPACTION_CHECK_INTERVAL = 2 * 60 * 60 * 1000;
const IDLE_COMPACTION_TOKENS = 64_000;

export { redactPushUrls } from './tool-results.js';

export class Engine {
  readonly questions: QuestionBridge;
  readonly schedules: Schedules;
  readonly goals: Goals;
  readonly proactive: Proactive;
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
  private recoveryRunning = false;
  private nextRecovery = 0;
  private nextCompactionCheck = Date.now() + COMPACTION_CHECK_INTERVAL;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private observations = new Map<string, { flush: () => void; dispose: () => void }>();
  private syncTimers = new Map<string, NodeJS.Timeout>();
  constructor(readonly store: Store, readonly config: Config) {
    this.goals = new Goals(store);
    this.proactive = new Proactive(store, this.goals);
    this.questions = new QuestionBridge(this);
    this.blade = new BladeRuntime(store, config, (c, s) => this.observe(c, s), c => conversationTools(this, c));
    this.modelSettings = new ModelSettingsService(store, this.blade);
    this.profiles = new ProfileService(store, this.blade);
    this.email = new EmailService(store, fetch, Date.now, owner => this.profiles.refresh(owner));
    this.delegation = new NaiveDelegation(store, () => this.wake());
    this.schedules = new Schedules(store, (owner,script,cwd) => this.blade.client(owner).sandbox.execute({ script,cwd }), this.delegation);
  }
  start() { this.timer = setInterval(() => { this.wake(); void this.schedules.tick().catch(error => console.error(this.safeError(error))); }, 3000); this.wake(); }
  wake() { this.store.ledger.source.exit(() => this.dispatch()); }
  private dispatch() {
    if (this.closed) return;
    const checkCompaction = Date.now() >= this.nextCompactionCheck;
    if (checkCompaction) this.nextCompactionCheck = Date.now() + COMPACTION_CHECK_INTERVAL;
    this.deliverPushes();
    if(!this.recoveryRunning && Date.now()>=this.nextRecovery) {
      this.nextRecovery=Date.now()+5000;this.recoveryRunning=true;
      const work=reconcileConnectorRecoveries(this).finally(()=>{this.recoveryRunning=false;this.inFlight.delete(work);});
      this.inFlight.add(work);
    }

    for (const user of this.store.all<{ id: string }>('SELECT id FROM users')) if (!this.resetting.has(user.id)) {
      try { this.proactive.tick(user.id); }
      catch (error) { console.error('PA background preparation failed:', this.safeError(error)); }
    }
    const conversations = this.store.all<ConversationRow>(`SELECT c.* FROM conversations c WHERE
      (c.ba_id IS NOT NULL AND c.status IN ('running','waiting_for_input'))
      UNION SELECT c.* FROM commands q JOIN conversations c ON c.id=q.conversation_id WHERE q.status IN ('pending','uncertain')
      UNION SELECT c.* FROM tasks t JOIN conversations c ON c.task_id=t.id WHERE t.status IN ('running','waiting','stopping')
      UNION SELECT c.* FROM commands q JOIN conversations c ON c.id=q.conversation_id WHERE c.role='title' AND q.status='sent'
      UNION SELECT c.* FROM activity_runs r JOIN conversations c ON c.id=r.conversation_id JOIN commands q ON q.id=r.command_id WHERE q.status NOT IN ('cancelled','failed') AND (r.status IN ('pending','running','waiting_for_input','steered') OR (r.task_id IS NOT NULL AND r.reported=0))
      UNION SELECT c.* FROM proactive_state p JOIN conversations c ON c.id=p.conversation_id WHERE p.command_id IS NOT NULL`);
    const selected = new Set(conversations.map(c => c.id));
    for (const main of this.store.all<ConversationRow>("SELECT * FROM conversations WHERE role='main' AND ba_id IS NOT NULL")) {
      if ((checkCompaction || this.blade.needsConfigurationSync(main.id)) && !selected.has(main.id)) conversations.push(main);
    }
    for (const conversation of conversations) if (!this.resetting.has(conversation.owner) && !this.busy.has(conversation.id)) {
      this.busy.add(conversation.id);
      const work = this.process(conversation, checkCompaction).catch(error => {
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
          const commandId = this.store.command(owner, conversationId, 'instruction', { content: turn.notice, pushSource: turn.source, contextAttachments: turn.contextAttachments });
          this.store.markPushesRouted(turn.eventIds, commandId, `外部推送：${turn.source}`);
          // Name the activity from its events like user input; the push source
          // is an internal ID and stays only as the initial fallback title.
          const activityId = this.store.ledger.run(commandId)?.activity_id;
          if (activityId) {
            const title = this.store.createConversation(owner, '活动标题', null, 'title');
            const material = pushTitleInput(turn);
            this.store.command(owner, title.id, 'instruction', { content: material.content, titleFor: activityId, prompt: 'push', keepListed: !material.complete });
          }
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
  private async generateTitle(conversation: ConversationRow) {
    const command = this.store.get<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','sent') ORDER BY rowid LIMIT 1", conversation.id);
    if (!command) return;
    const payload = JSON.parse(command.payload);
    this.store.run("UPDATE commands SET status='sent' WHERE id=?", command.id);
    try {
      const options = await this.modelSettings.sendOptions(conversation.owner);
      const result = await this.blade.client(conversation.owner).llm.chat.completions.create({
        model: options.model!, messages: [{ role: 'system', content: payload.prompt === 'push' ? PUSH_TITLE_PROMPT : TITLE_PROMPT }, { role: 'user', content: payload.content }],
        tools: [{ type: 'function', function: { name: 'record_activity_title', description: '提交标题及是否列为独立事项的判断', parameters: { type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: 120 }, showInActivities: { type: 'boolean' } }, required: ['title', 'showInActivities'], additionalProperties: false } } }],
      });
      const calls = result.choices[0]?.message.tool_calls;
      if (calls?.length !== 1 || calls[0].function.name !== 'record_activity_title') throw new Error('模型未提交标题工具调用');
      const title = activityTitle.parse(JSON.parse(calls[0].function.arguments));
      this.store.run('UPDATE activity_threads SET title=?,listed=? WHERE owner=? AND id=?', title.title, Number(title.showInActivities || payload.keepListed === true), conversation.owner, payload.titleFor);
    } catch (error) {
      if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'title_error', { message: this.safeError(error) });
    } finally {
      if (this.store.conversation(conversation.id)) {
        this.store.run("UPDATE commands SET status='finished' WHERE id=?", command.id);
        this.store.run("UPDATE conversations SET status='completed' WHERE id=?", conversation.id);
        this.store.event(conversation.owner);
      }
    }
  }
  private async process(conversation: ConversationRow, checkCompaction = false) {
    if (conversation.role === 'title') return this.generateTitle(conversation);
    if (conversation.role === 'display') {
      this.store.run("UPDATE commands SET status='cancelled' WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id);
      if (conversation.ba_id && ['running','waiting_for_input'].includes(conversation.status)) await this.blade.retire(conversation);
      this.store.run("UPDATE conversations SET status='interrupted' WHERE id=?", conversation.id); return;
    }
    if (conversation.role === 'proactive') {
      this.proactive.cancelPending(conversation);
      if (!this.store.get('SELECT owner FROM proactive_state WHERE conversation_id=? AND command_id IS NOT NULL', conversation.id)) return;
    }
    let task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
    if (task?.status === 'stopping') {
      // A tool can wake us before its synchronous transaction commits. Retry from the durable stop request.
      if (this.store.inTransaction) return;
      if (conversation.ba_id) {
        const session = await this.blade.connect(conversation.id);
        const state = session.getState();
        for (const item of state.queue.items) if (item.status === 'pending') {
          const cancelled = await session.cancelQueuedMessage(item.id, item.version); if (!cancelled.ok) throw new Error('停止待执行输入失败');
        }
        if (state.isStreaming || state.status === 'running' || state.status === 'waiting_for_input') await session.stop();
        if (!await this.captureStoppedRuns(conversation, session)) return;
        this.releaseConversation(conversation, session);
      }
      if (!this.store.conversation(conversation.id)) return;
      const stoppedTaskId = task.id;
      this.store.transaction(() => {
        this.store.run("UPDATE commands SET status='cancelled' WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id);
        this.store.setTask(conversation.owner, stoppedTaskId, 'stopped');
        for (const link of this.store.all<{ generation: number }>("SELECT generation FROM goal_action_tasks WHERE owner=? AND task_id=? AND json_extract(snapshot,'$.finishedAt') IS NULL", conversation.owner, stoppedTaskId)) {
          const published = this.store.all<{ sequence: number; attachments: string }>("SELECT m.sequence,m.attachments FROM activity_publications p JOIN messages m ON m.id=p.message_id JOIN commands c ON c.id=p.command_id WHERE p.owner=? AND c.conversation_id=? AND json_extract(c.payload,'$.taskGeneration')=?", conversation.owner, conversation.id, link.generation);
          this.goals.finishActionTask(conversation.owner, stoppedTaskId, link.generation, '执行已停止，未形成最终结果。', 'stopped', null, { messageSequences: published.map(m => m.sequence), fileIds: published.flatMap(m => JSON.parse(m.attachments).map((f: { id: string }) => f.id)) });
        }
        this.store.run("UPDATE activity_runs SET status=CASE WHEN status IN ('pending','running','waiting_for_input') THEN 'interrupted' ELSE status END,reported=1 WHERE conversation_id=?", conversation.id);
      });
      this.questions.closeConversation(conversation.id);
      this.blade.releaseProvider(conversation.id);
      this.store.run("UPDATE conversations SET status='interrupted' WHERE id=?", conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'stopped', { taskId: task.id }); return;
    }
    if (task?.status === 'stopped') { this.questions.closeConversation(conversation.id); this.blade.releaseProvider(conversation.id); return; }
    const session = await this.blade.connect(conversation.id);
    const mainInput = conversation.role === 'main' && !!this.store.get("SELECT id FROM commands WHERE conversation_id=? AND kind IN ('user','instruction') AND status IN ('pending','uncertain') LIMIT 1", conversation.id);
    // BA owns admission for main inputs, including while compaction is active.
    if (!mainInput && (session.getState().activeCompaction || session.getState().compactionPending)) return;
    const userInput = conversation.role === 'main' && !!this.store.get("SELECT id FROM commands WHERE conversation_id=? AND kind='user' AND status IN ('pending','uncertain') LIMIT 1", conversation.id);
    const canSteer = () => mainInput && (session.getState().isStreaming || ['running', 'waiting_for_input'].includes(session.getState().status ?? '') || !!session.getState().activeCompaction || session.getState().compactionPending);
    if (!mainInput) await this.settleLedger(conversation, session);
    if (conversation.task_id) await this.reconcile(conversation, session, false);
    const current = this.store.conversation(conversation.id); if (!current) return;
    conversation = current;
    if (!this.store.conversation(conversation.id)) return;
    const configurationReady = canSteer() || await this.blade.ensureConfiguration(conversation);
    this.questions.sync(conversation, session);
    const commands = this.store.all<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain') ORDER BY CASE WHEN kind='user' THEN 0 WHEN kind='answer' THEN 1 WHEN kind='instruction' THEN 2 ELSE 3 END,created_at,rowid", conversation.id);
    const retry = commands.find(c => c.kind !== 'answer' && (!userInput || c.kind === 'user') && (!mainInput || c.kind === 'user' || c.kind === 'instruction') && JSON.parse(c.payload).prepared);
    if (retry && configurationReady) { await this.deliverPrepared(retry, session, JSON.parse(retry.payload).prepared); return; }
    if (mainInput && !session.getState().isStreaming && session.getState().status === 'waiting_for_input') {
      let active = this.store.get<{ execution_id: string }>("SELECT execution_id FROM activity_runs WHERE conversation_id=? AND execution_id IS NOT NULL AND status IN ('pending','running','waiting_for_input') ORDER BY rowid DESC LIMIT 1", conversation.id);
      if (!active) {
        const answer = this.store.get<CommandRow>("SELECT c.* FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE c.conversation_id=? AND c.kind='answer' AND c.status='sent' AND r.status IN ('pending','running') ORDER BY c.rowid DESC LIMIT 1", conversation.id);
        if (answer) {
          const executionId = await this.questions.executionId(answer);
          if (executionId) { this.store.run('UPDATE activity_runs SET execution_id=? WHERE command_id=?', executionId, answer.id); active = { execution_id: executionId }; }
        }
      }
      await session.stop(active?.execution_id);
      return;
    }
    for (const command of commands) {
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      if (command.kind === 'answer') {
        await this.questions.deliver(command, session);
        continue;
      }
      if (conversation.role === 'main' && command.kind === 'result') {
        const running = session.getState();
        if (running.isStreaming || running.status === 'running' || running.status === 'waiting_for_input') {
          break;
        }
        // A sent input may not have reached the observer yet. Resolve it before opening another run.
        if (this.store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running') AND command_id IN (SELECT id FROM commands WHERE status IN ('sent','uncertain')) LIMIT 1", conversation.id)) break;
      }
      if (conversation.task_id && (session.getState().isStreaming || ['running','waiting_for_input'].includes(session.getState().status ?? ''))) break;
      const waitingForUser = () => !(conversation.role === 'main' && ['user', 'instruction'].includes(command.kind)) && session.getState().status === 'waiting_for_input';
      if (waitingForUser()) continue;
      const payload = JSON.parse(command.payload) as { content: string; contextAttachments?: ContextAttachment[]; messageId?: string; attachments?: string[]; replyTo?: string; prepared?: PreparedSend };
      if (!configurationReady) break;
      if (payload.prepared) {
        await this.deliverPrepared(command, session, payload.prepared);
        if (conversation.role === 'main' || conversation.task_id) break;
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
      if (!(['user', 'instruction'].includes(command.kind) && canSteer()) && !await this.blade.ensureConfiguration(conversation)) break;
      if (waitingForUser()) continue;
      if (conversation.role === 'main') {
        try { payload.contextAttachments = [...(payload.contextAttachments ?? []).filter(item => item.id !== 'pa:user-memory'), memoryContext(this.store, conversation.owner)]; }
        catch (error) { this.store.debug(conversation.owner, conversation.id, 'memory_failed', { message: this.safeError(error) }); }
      }
      try {
        payload.prepared = session.prepareSend(content, { mode: 'executing', queueWhenRunning: conversation.role !== 'main' || !['user', 'instruction'].includes(command.kind), ...(conversation.task_id ? { headless: true } : {}), ...modelOptions, ...(payload.contextAttachments ? { contextAttachments: payload.contextAttachments } : {}) });
      } catch (error) {
        if (command.kind !== 'result') throw error;
        const message = `内部回执未发送：${this.safeError(error)}`;
        this.store.run("UPDATE commands SET status='failed',error=? WHERE id=?", message, command.id);
        this.store.debug(command.owner, conversation.id, 'error', { message, commandId: command.id });
        continue;
      }
      this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
      this.store.ledger.prepare(command.id, payload.prepared.requestId);
      await this.deliverPrepared(command, session, payload.prepared);
      if (conversation.role === 'main' || conversation.task_id) break;
    }
    await this.settleLedger(conversation, session);
    await this.reconcile(conversation, session);
    if (checkCompaction) await this.compactIdleMain(conversation, session);
  }
  private async compactIdleMain(conversation: ConversationRow, session: AgentSession) {
    if (conversation.role !== 'main' || !conversation.ba_id) return;
    const idle = () => {
      const state = session.getState();
      return !this.closed && !this.resetting.has(conversation.owner) &&
        this.store.conversation(conversation.id)?.ba_id === conversation.ba_id &&
        state.connection === 'connected' && !state.isStreaming && !state.activeCompaction && !state.compactionPending &&
        ['created', 'completed', 'failed', 'interrupted'].includes(state.status ?? '') &&
        !this.startingInputs.has(conversation.id) &&
        !state.queue.items.some(item => ['pending', 'claimed', 'delivering'].includes(item.status)) &&
        !this.store.get("SELECT id FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain') LIMIT 1", conversation.id) &&
        !this.store.get("SELECT r.command_id FROM activity_runs r JOIN commands c ON c.id=r.command_id WHERE r.conversation_id=? AND c.status NOT IN ('cancelled','failed') AND r.status IN ('pending','running','waiting_for_input','steered') LIMIT 1", conversation.id);
    };
    if (!idle()) return;
    const stats = await this.blade.client(conversation.owner).sessions.getSessionContextStats(conversation.ba_id);
    if (stats.tokens_used <= IDLE_COMPACTION_TOKENS || !idle()) return;
    const result = await session.compact();
    this.store.debug(conversation.owner, conversation.id, 'idle_compaction', { tokensBefore: stats.tokens_used, ...result });
  }
  private async deliverPrepared(command: CommandRow, session: AgentSession, request: PreparedSend) {
    const source = this.store.conversation(command.conversation_id);
    if (source?.task_id && ['stopping', 'stopped'].includes(this.store.task(command.owner, source.task_id)?.status ?? '')) return;
    if (source?.role === 'proactive') {
      this.proactive.cancelPending(source);
      if (this.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command.id)?.status === 'cancelled') return;
    }
    this.store.ledger.prepare(command.id, request.requestId);
    this.store.run("UPDATE commands SET status='uncertain',error=NULL WHERE id=?", command.id);
    const receipt = await session.sendPrepared(request);
    if (!this.store.conversation(command.conversation_id)) return;
    // A stop request can arrive while BA is accepting this input. Keep the
    // stop state and let the existing stop path cancel the accepted execution.
    if (source?.task_id && ['stopping', 'stopped'].includes(this.store.task(command.owner, source.task_id)?.status ?? '')) {
      if (receipt.status === 'accepted') this.markSent(command);
      this.wake(); return;
    }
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
    this.store.transaction(() => {
      this.store.run("UPDATE commands SET status='sent',error=NULL WHERE id=?", command.id);
      const payload = JSON.parse(command.payload);
      if (payload.messageId) this.store.run("UPDATE messages SET delivery='sent' WHERE id=?", payload.messageId);
      if (payload.questionReply) this.store.run("UPDATE ask_user_questions SET status='answered' WHERE message_id=? AND reply_message_id=? AND status='submitting'", payload.questionReply, payload.messageId);
      this.store.event(command.owner);
    });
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
      if (conversation.role === 'display' || conversation.role === 'title') return;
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
      for (const message of messages) {
        for (const tool of message.tool_calls ?? []) captureConnectorRecovery(this, conversation, tool);
        persisted.add(message);
      }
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
  private async reconcile(conversation: ConversationRow, session: AgentSession, release = true) {
    if (conversation.role === 'proactive') {
      if (await this.proactive.settle(conversation, session)) this.releaseConversation(conversation, session);
      return;
    }
    if (!conversation.task_id || !this.store.conversation(conversation.id)) return;
    // Every physical worker execution gets its own result receipt, even when append reuses a session.
    const runs = this.store.all<{ command_id: string; activity_id: string; status: string; output: string; result: string }>("SELECT * FROM activity_runs WHERE conversation_id=? AND reported=0 AND status IN ('completed','failed','interrupted') ORDER BY rowid", conversation.id);
    for (const run of runs) this.store.transaction(() => {
      const task = this.store.task(conversation.owner, conversation.task_id!)!;
      const submitted = JSON.parse(run.result) as { result?: string; err_msg?: string; runtime_error?: string };
      const error = submitted.err_msg || (run.status === 'failed' ? submitted.runtime_error || '任务执行失败' : typeof submitted.result !== 'string' || typeof submitted.err_msg !== 'string' ? '任务未通过 submit_result 提交结果' : '');
      const status = run.status === 'completed' && !error ? 'succeeded' : run.status === 'interrupted' ? 'stopped' : 'failed';
      const published = this.store.all<{ id: string; sequence: number; attachments: string }>('SELECT m.id,m.sequence,m.attachments FROM activity_publications p JOIN messages m ON m.id=p.message_id WHERE p.owner=? AND p.activity_id=? AND p.command_id=? ORDER BY m.sequence', conversation.owner, run.activity_id, run.command_id);
      const publications = published.map(m => ({ messageId: m.id, content: this.store.messageText(conversation.owner, m.id), attachments: JSON.parse(m.attachments) }));
      const payload = JSON.parse(this.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', run.command_id)!.payload);
      const sequences = published.map(m => m.sequence);
      const actionLink = typeof payload.taskGeneration === 'number' ? this.goals.finishActionTask(conversation.owner, task.id, payload.taskGeneration, run.output, status, status === 'failed' ? error : null, { messageSequences: sequences, fileIds: publications.flatMap(m => m.attachments.map((f: { id: string }) => f.id)) }) : undefined;
      this.store.command(conversation.owner, this.store.main(conversation.owner).id, 'result', {
        activityId: run.activity_id,
        content: '执行助手已返回结果，请处理这个活动的结果并完成收尾。这是内部回执，不是用户新指令。',
        contextAttachments: [{ id: run.command_id, label: task.title, content: `状态：${status}\n\n${run.output || '暂无结果'}${error ? `\n未完成原因：${error}` : ''}${actionLink ? `\n\nactionId: ${actionLink.actionId}\n${ACTION_ID_HINT}\n真实结果已写回目标，请核对并用 goal_action_resolve 提交业务结论。` : ''}`, data: { taskId: task.id, status, published: publications, ...actionLink } }],
      });
      this.store.run('UPDATE activity_runs SET reported=1 WHERE command_id=?', run.command_id);
      const pending = this.store.get("SELECT id FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id);
      if (!pending) this.store.setTask(conversation.owner, task.id, status, status === 'failed' ? error : null);
    });
    const state = session.getState();
    if (state.status === 'waiting_for_input') this.store.setTask(conversation.owner, conversation.task_id, 'waiting');
    // A send ACK can precede its first snapshot; keep the provider until the durable execution settles.
    const unsettled = this.store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running','waiting_for_input') LIMIT 1", conversation.id);
    if (release && !unsettled && !state.isStreaming && ['completed','failed','interrupted'].includes(state.status ?? '') && !state.queue.items.some(i => ['pending','claimed','delivering'].includes(i.status)) && !this.store.get("SELECT id FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain')", conversation.id)) this.releaseConversation(conversation, session);
  }
  private async captureStoppedRuns(conversation: ConversationRow, session: AgentSession) {
    const commands = this.store.all<CommandRow>("SELECT c.* FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE c.conversation_id=? AND r.status IN ('pending','running','waiting_for_input') ORDER BY c.rowid", conversation.id);
    let entries: LedgerEntry[] | undefined;
    const consumed: { command: CommandRow; executionId: string }[] = [];
    for (const command of commands) {
      const payload = JSON.parse(command.payload);
      if (command.kind === 'answer' ? command.status === 'pending' : !payload.prepared) {
        this.store.run("UPDATE commands SET status='cancelled' WHERE id=?", command.id);
        continue;
      }
      let executionId: string | null | undefined;
      if (command.kind === 'answer') executionId = await this.questions.executionId(command);
      else {
        const delivery = await session.getDelivery(payload.prepared.requestId);
        if (delivery.status === 'not_found' || delivery.queueStatus === 'cancelled') {
          this.store.run("UPDATE commands SET status='cancelled' WHERE id=?", command.id);
          continue;
        }
        if (delivery.status !== 'accepted' || delivery.queueStatus !== 'consumed') return false;
        executionId = delivery.executionId;
      }
      if (!executionId) return false;
      const result = await this.blade.client(conversation.owner).sessions.getRunResult<LedgerEntry['structured_result']>(conversation.ba_id!, executionId);
      if (!result) return false;
      entries ??= await this.blade.client(conversation.owner).json<LedgerEntry[]>('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id!)}/messages`);
      if (!this.store.conversation(conversation.id)) return false;
      this.store.ledger.finish(command.id, executionId, [...entries, result]);
    }
    return true;
  }
  private async settleLedger(conversation: ConversationRow, session: AgentSession) {
    if (!['main', 'worker'].includes(conversation.role) || !conversation.ba_id) return;
    const commands = this.store.all<CommandRow>(`SELECT c.* FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE c.conversation_id=? AND c.status='sent' AND r.status IN ('pending','running','waiting_for_input','steered')`, conversation.id);
    let entries: LedgerEntry[] | undefined;
    const consumed: { command: CommandRow; executionId: string }[] = [];
    for (const command of commands) {
      const payload = JSON.parse(command.payload);
      const delivery = payload.prepared ? await session.getDelivery(payload.prepared.requestId) : undefined;
      const executionId = command.kind === 'answer' ? await this.questions.executionId(command) : delivery?.executionId;
      if (!executionId || delivery && delivery.queueStatus !== 'consumed') continue;
      this.store.ledger.consume(command.id, executionId);
      consumed.push({ command, executionId });
    }
    // Resolve every input's ownership before assigning a shared run's final result.
    for (const { command, executionId } of consumed) {
      const payload = JSON.parse(command.payload);
      // Durable run_end is the completion authority; a stop ACK is only a request.
      const result = await this.blade.client(conversation.owner).sessions.getRunResult<LedgerEntry['structured_result']>(conversation.ba_id, executionId);
      if (!result) continue;
      entries ??= await this.blade.client(conversation.owner).json<LedgerEntry[]>('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id)}/messages`);
      this.store.ledger.finish(command.id, executionId, [...entries, result]);
      this.store.event(conversation.owner);
      if (command.kind === 'result' && this.store.ledger.run(command.id)?.status === 'interrupted') {
        const { prepared: _, ...retry } = payload;
        this.store.command(command.owner, conversation.id, 'result', retry);
      }
    }
  }
  safeError(error: unknown) {
    const message = error instanceof Error ? error.message : '连接失败';
    return message.replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[凭据已隐藏]').slice(0, 500);
  }
  close() { this.closed = true; this.schedules.close(); clearInterval(this.timer); for (const observer of this.observations.values()) observer.dispose(); this.blade.dispose(); }
}
