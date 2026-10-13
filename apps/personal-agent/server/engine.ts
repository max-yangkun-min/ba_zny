import type { AgentSession, PreparedSend } from '@blade-hq/agent-client';
import { getTextContent } from '@blade-hq/agent-client';
import { BladeRuntime } from './blade.js';
import { Store, type ConversationRow, type CommandRow } from './store.js';
import { describeActivity } from './activity.js';
import type { AssistantActivity } from '../shared/types.js';
import type { Config } from './config.js';
import { NaiveDelegation, type DelegationPort } from './delegation.js';

export class Engine {
  readonly blade: BladeRuntime;
  readonly delegation: DelegationPort;
  private activities = new Map<string, AssistantActivity>();
  snapshot(owner: string) {
    const snapshot = this.store.snapshot(owner);
    snapshot.conversations = snapshot.conversations.map(c => ({ ...c, activity: this.activities.get(c.id) }));
    return snapshot;
  }
  private busy = new Set<string>();
  private resetting = new Set<string>();
  isResetting(owner: string) { return this.resetting.has(owner); }
  async reset(owner: string) {
    this.resetting.add(owner);
    const conversations = this.store.all<ConversationRow>('SELECT * FROM conversations WHERE owner=?', owner);
    try {
      // Revoking old identities first prevents in-flight callbacks from publishing again.
      const main = this.store.reset(owner);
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
    } finally { this.resetting.delete(owner); this.store.event(owner, 'reset'); this.wake(); }
  }
  private timer?: NodeJS.Timeout;
  private closed = false;
  private syncTimers = new Map<string, NodeJS.Timeout>();
  constructor(readonly store: Store, config: Config) {
    this.blade = new BladeRuntime(store, config, (c, s) => this.observe(c, s));
    this.delegation = new NaiveDelegation(store, () => this.wake());
    // An interrupted acknowledgement is reconciled against BA history/queue, never blindly resent.
    store.run("UPDATE commands SET status='uncertain' WHERE status='sending'");
  }
  start() { this.timer = setInterval(() => this.wake(), 3000); this.wake(); }
  wake() {
    if (this.closed) return;
    const conversations = this.store.all<ConversationRow>(`SELECT c.* FROM conversations c WHERE
      (c.ba_id IS NOT NULL AND c.status IN ('running','waiting_for_input'))
      OR (c.ba_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workspace_bindings w WHERE w.conversation_id=c.id))
      OR EXISTS(SELECT 1 FROM commands q WHERE q.conversation_id=c.id AND q.status IN ('pending','uncertain'))
      OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=c.task_id AND t.status IN ('running','waiting','stopping'))`);
    for (const main of this.store.all<ConversationRow>('SELECT * FROM conversations WHERE task_id IS NULL AND ba_id IS NOT NULL')) {
      if (this.blade.needsConfigurationSync(main.id) && !conversations.some(c => c.id === main.id)) conversations.push(main);
    }
    for (const conversation of conversations) if (!this.resetting.has(conversation.owner) && !this.busy.has(conversation.id)) {
      this.busy.add(conversation.id);
      void this.process(conversation).catch(error => {
        if (this.store.conversation(conversation.id)) this.store.debug(conversation.owner, conversation.id, 'connection_error', { message: this.safeError(error) }, 'connection_error');
      }).finally(() => this.busy.delete(conversation.id));
    }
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
      this.store.run("UPDATE conversations SET status='interrupted' WHERE id=?", conversation.id);
      this.store.debug(conversation.owner, conversation.id, 'stopped', { taskId: task.id }); return;
    }
    if (task?.status === 'stopped') return;
    const session = await this.blade.connect(conversation.id);
    const current = this.store.conversation(conversation.id); if (!current) return;
    conversation = current;
    if (!await this.blade.ensureWorkspace(conversation)) { this.reconcile(conversation, session); return; }
    if (!this.store.conversation(conversation.id)) return;
    const configurationReady = await this.blade.ensureConfiguration(conversation);
    const commands = this.store.all<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain') ORDER BY created_at,rowid", conversation.id);
    for (const command of commands) {
      if (!this.store.conversation(conversation.id)) return;
      task = conversation.task_id ? this.store.task(conversation.owner, conversation.task_id) : undefined;
      if (task?.status === 'stopping' || task?.status === 'stopped') break;
      const marker = `[delivery:${command.id}]`;
      const payload = JSON.parse(command.payload) as { content: string; messageId?: string; attachments?: string[]; replyTo?: string; deliveryVersion?: number; prepared?: PreparedSend };
      if (command.status === 'uncertain' && !payload.prepared) {
        const history = await this.blade.client(conversation.owner).sessions.getSessionHistory(conversation.ba_id!);
        await session.refreshQueue();
        if (!this.store.conversation(conversation.id)) return;
        const state = session.getState();
        const accepted = history.nodes.some(m => m.role === 'user' && getTextContent(m.content).includes(marker)) || state.queue.items.some(item => item.content.includes(marker));
        if (accepted) { await this.resumeAcceptedInput(command, session, marker); this.markSent(command); }
        else this.store.debug(command.owner, conversation.id, 'delivery_uncertain', { commandId: command.id, message: '发送回执丢失，未自动重发以避免重复执行' }, command.id);
        continue;
      }
      if (!configurationReady) break;
      if (payload.prepared) {
        await this.deliverPrepared(command, session, payload.prepared);
        continue;
      }
      const paths: { fileId: string; name: string; path: string }[] = [];
      for (const fileId of payload.attachments ?? []) paths.push({ fileId, name: this.store.file(conversation.owner, fileId)!.name, path: await this.blade.upload(conversation, fileId) });
      if (!this.store.conversation(conversation.id)) return;
      const referenced = payload.replyTo ? this.store.message(command.owner, payload.replyTo) : null;
      const content = `${payload.deliveryVersion ? '' : `${marker}\n`}${command.kind === 'result' ? '任务内部回执（无需重复向用户转发）：' : ''}${payload.content}${referenced ? `\n引用的用户时间线消息：\n${referenced.content}` : ''}${paths.length ? `\n用户附件（委派或追加任务时可用 attachments 转交 fileId）：\n${JSON.stringify(paths)}` : ''}${this.blade.workspaceContext(conversation)}`;
      if (payload.deliveryVersion) {
        payload.prepared = session.prepareSend(content, { mode: 'executing' });
        // Commit the immutable SDK request before any network submission.
        this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
        await this.deliverPrepared(command, session, payload.prepared);
        continue;
      }
      this.store.run("UPDATE commands SET status='sending',error=NULL WHERE id=?", command.id);
      try {
        if (session.getState().activeCompaction) {
          this.store.run("UPDATE commands SET status='pending' WHERE id=?", command.id); break;
        }
        const accepted = await session.send(content, { queueWhenRunning: true, mode: 'executing' });
        if (!this.store.conversation(conversation.id)) return;
        if (!accepted) {
          // The published SDK also returns false on acknowledgement timeout. Do not blindly
          // resend: the operation may already be executing. Reconcile history/queue first.
          this.store.run("UPDATE commands SET status='uncertain' WHERE id=?", command.id);
          if (payload.messageId) this.store.run("UPDATE messages SET delivery='uncertain' WHERE id=?", payload.messageId);
          this.store.event(command.owner); break;
        }
        await this.resumeAcceptedInput(command, session, marker);
        this.markSent(command);
        if (conversation.task_id) this.store.setTask(conversation.owner, conversation.task_id, 'running');
      } catch (error) {
        if (!this.store.conversation(conversation.id)) return;
        this.store.run("UPDATE commands SET status='uncertain',error=? WHERE id=?", this.safeError(error), command.id);
        if (payload.messageId) this.store.run("UPDATE messages SET delivery='uncertain' WHERE id=?", payload.messageId);
        this.store.event(command.owner); throw error;
      }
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
    const queue = session.getState().queue;
    if (command.kind !== 'result' && queue.paused && receipt.queueStatus === 'pending') {
      const resumed = await session.resumeQueue();
      if (!resumed.ok) throw new Error(resumed.message ?? '等待队列暂未恢复');
    }
    this.markSent(command);
    const conversation = this.store.conversation(command.conversation_id);
    if (conversation?.task_id) this.store.setTask(command.owner, conversation.task_id, 'running');
  }
  private async resumeAcceptedInput(command: CommandRow, session: AgentSession, marker: string) {
    if (!this.store.conversation(command.conversation_id)) return;
    // A fresh explicit input resumes BA's paused waiting queue. Internal task
    // receipts never restart a paused assistant by themselves.
    const queue = session.getState().queue;
    if (command.kind === 'result' || !queue.paused || !queue.items.some(item => item.status === 'pending' && item.content.includes(marker))) return;
    const resumed = await session.resumeQueue();
    if (!resumed.ok) throw new Error(resumed.message ?? '等待队列暂未恢复');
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
            content: message.content, status: message.status,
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
    const pending = this.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE conversation_id=? AND status IN ('pending','sending','uncertain')", conversation.id)!.n;
    const state = session.getState();
    if (pending || state.queue.items.some(i => i.status === 'pending' || i.status === 'delivering' || i.status === 'claimed')) return;
    // send() acknowledges acceptance before the new turn appears in the SDK
    // projection. A completed snapshot from the previous generation is not a
    // completion receipt for the just-accepted instruction.
    const instruction = this.store.get<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND kind='instruction' ORDER BY rowid DESC LIMIT 1", conversation.id);
    if (instruction) {
      const marker = `[delivery:${instruction.id}]`;
      const payload = JSON.parse(instruction.payload) as { deliveryVersion?: number; prepared?: PreparedSend };
      const inputIndex = state.messages.findLastIndex(m => m.role === 'user' && (payload.deliveryVersion
        ? !!payload.prepared && m.client_request_id === payload.prepared.requestId
        : getTextContent(m.content).includes(marker)));
      if (inputIndex < 0) return;
      const replies = state.messages.slice(inputIndex + 1).filter(m => m.role === 'assistant');
      if (state.status === 'completed' && (!replies.length || replies.some(m => m.tool_calls?.some(t => t.status === 'pending' || t.status === 'awaiting_answer')))) return;
    }
    if (state.status === 'waiting_for_input') { if (task.status !== 'waiting') this.store.setTask(conversation.owner, task.id, 'waiting'); return; }
    const status = state.status === 'completed' ? 'succeeded' : state.status === 'failed' ? 'failed' : state.status === 'interrupted' ? 'stopped' : null;
    if (!status || state.isStreaming || task.status === status) return;
    this.store.transaction(() => {
      this.store.setTask(conversation.owner, task.id, status, status === 'failed' ? state.errorMessage : null);
      const generations = this.store.get<{ generation: number; reported_generation: number }>('SELECT generation,reported_generation FROM tasks WHERE id=?', task.id)!;
      if (generations.generation > generations.reported_generation) {
        this.store.run('UPDATE tasks SET reported_generation=generation WHERE id=?', task.id);
        this.store.command(conversation.owner, this.store.main(conversation.owner).id, 'result', {
          content: JSON.stringify({ taskId: task.id, title: task.title, status, result: this.blade.finalResult(session), notice: status === 'failed' ? '只内部处理，不主动向用户通知失败' : '该任务可能已直接发布消息，请勿重复转发' }),
        });
      }
    });
    this.wake();
  }
  safeError(error: unknown) {
    const message = error instanceof Error ? error.message : '连接失败';
    return message.replace(/Bearer\s+\S+|sk-[\w-]+/gi, '[凭据已隐藏]').slice(0, 500);
  }
  close() { this.closed = true; clearInterval(this.timer); for (const timer of this.syncTimers.values()) clearTimeout(timer); this.blade.dispose(); }
}
