import { isMcpAppData } from '@blade-hq/agent-client';
import { backfillScheduleRuns } from './schedule-run-migration.js';
import { isMemoryTool } from './memory.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Store, ConversationRow, CommandRow } from './store.js';
import type { WorkActivity, WorkStep, WorkToolDetail, TaskStatus } from '../shared/types.js';
import { redactPushUrls } from './tool-results.js';

interface Source { activityId: string; commandId: string }
interface Run { command_id: string; activity_id: string; conversation_id: string; task_id: string | null; request_id: string | null; execution_id: string | null; status: string; output: string; reported: number; result: string }
/** A provider send receipt cannot replace the worker's persisted business result. */
export function workerOutcome(run: { status: string; result: string }, browserInput = false): { status: TaskStatus; error: string } {
  const submitted = JSON.parse(run.result) as { result?: string; err_msg?: string; runtime_error?: string };
  const error = submitted.err_msg || (run.status === 'failed' ? submitted.runtime_error || '任务执行失败' : run.status === 'completed' && !browserInput && (typeof submitted.result !== 'string' || typeof submitted.err_msg !== 'string') ? '任务未通过 submit_result 提交结果' : '');
  return { status: run.status === 'completed' && !error ? 'succeeded' : run.status === 'interrupted' ? 'stopped' : 'failed', error };
}
export interface LedgerEntry { id?: string; kind: string; input_run_id?: string; input_request_id?: string; client_request_id?: string; run_id?: string; model_recovery_from?: string; timestamp?: string; status?: string; output?: string; error?: string; structured_result?: { result?: string; err_msg?: string }; result?: unknown; data?: { status?: string; output?: string; tool_call_id?: string; ui?: Record<string, unknown> }; message?: { role?: string; content?: unknown; tool_calls?: { id: string; function?: { name?: string; arguments?: string } }[]; tool_call_id?: string; _error?: boolean } }
const active = new Set(['pending', 'running', 'waiting']);

/** Associations are written with the command, never inferred from titles or the latest session. */
export class Ledger {
  readonly source = new AsyncLocalStorage<Source>();
  private transaction<T>(action: () => T): T {
    return this.store.inTransaction ? action() : this.store.transaction(action);
  }
  constructor(private store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS activity_threads(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,source TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS activity_thread_owner ON activity_threads(owner,created_at DESC);
      CREATE TABLE IF NOT EXISTS activity_runs(command_id TEXT PRIMARY KEY,owner TEXT NOT NULL,activity_id TEXT NOT NULL,conversation_id TEXT NOT NULL,task_id TEXT,request_id TEXT,execution_id TEXT,status TEXT NOT NULL DEFAULT 'pending',output TEXT NOT NULL DEFAULT '',reported INTEGER NOT NULL DEFAULT 0,result TEXT NOT NULL DEFAULT '{}');
      CREATE INDEX IF NOT EXISTS activity_run_request ON activity_runs(conversation_id,request_id);
      CREATE INDEX IF NOT EXISTS activity_run_activity ON activity_runs(owner,activity_id);
      CREATE INDEX IF NOT EXISTS activity_run_conversation_status ON activity_runs(conversation_id,status);
      CREATE INDEX IF NOT EXISTS activity_run_dispatch ON activity_runs(status,conversation_id,command_id) WHERE status IN ('pending','running','waiting_for_input','steered');
      CREATE INDEX IF NOT EXISTS activity_run_unreported_task ON activity_runs(status,conversation_id,command_id) WHERE task_id IS NOT NULL AND reported=0;
      CREATE TABLE IF NOT EXISTS activity_publications(message_id TEXT PRIMARY KEY,owner TEXT NOT NULL,activity_id TEXT NOT NULL,command_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS activity_publication_activity ON activity_publications(owner,activity_id);
      CREATE INDEX IF NOT EXISTS activity_publication_command ON activity_publications(command_id);
      CREATE TABLE IF NOT EXISTS activity_steps(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL,command_id TEXT NOT NULL,tool_id TEXT NOT NULL,description TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(command_id,tool_id));`);
    const runColumns = store.all<{name: string}>('PRAGMA table_info(activity_runs)');
    if (!runColumns.some(column => column.name === 'schedule_run_id')) store.transaction(() => {
      store.db.exec('ALTER TABLE activity_runs ADD COLUMN schedule_run_id TEXT');
      backfillScheduleRuns(store);
    });
    store.db.exec('CREATE INDEX IF NOT EXISTS activity_schedule_run ON activity_runs(owner,schedule_run_id)');
    const columns = store.db.prepare('PRAGMA table_info(activity_threads)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'listed')) store.db.exec('ALTER TABLE activity_threads ADD COLUMN listed INTEGER NOT NULL DEFAULT 1');
    const stepColumns = store.db.prepare('PRAGMA table_info(activity_steps)').all() as { name: string }[];
    if (!stepColumns.some(column => column.name === 'detail')) store.db.exec("ALTER TABLE activity_steps ADD COLUMN detail TEXT NOT NULL DEFAULT '{}'");
  }
  track(owner: string, conversation: ConversationRow, commandId: string, kind: string, payload: Record<string, unknown>) {
    if (!['main', 'worker', 'assistant'].includes(conversation.role)) return;
    if (kind === 'answer' && !payload.activityId) payload.activityId = this.store.get<{ activity_id: string }>("SELECT r.activity_id FROM activity_runs r JOIN commands c ON c.id=r.command_id WHERE r.conversation_id=? AND c.status='sent' ORDER BY r.rowid DESC LIMIT 1", conversation.id)?.activity_id;
    let activityId = typeof payload.activityId === 'string' ? payload.activityId : this.source.getStore()?.activityId;
    if (!activityId) {
      activityId = randomUUID();
      const title = kind === 'user' ? String(payload.content || '附件消息').slice(0, 60) : conversation.task_id ? conversation.title : String(payload.title || payload.pushSource || '后台活动');
      // Unrelated external events stay internal until the main agent records actual work.
      this.store.run('INSERT INTO activity_threads(id,owner,title,source,created_at,listed) VALUES(?,?,?,?,?,?)', activityId, owner, title, kind === 'user' ? 'user' : 'background', new Date().toISOString(), Number(!payload.pushSource && conversation.role !== 'assistant'));
    }
    if (!this.store.get('SELECT id FROM activity_threads WHERE id=? AND owner=?', activityId, owner)) throw new Error('活动来源不存在');
    payload.activityId = activityId;
    if (conversation.task_id && payload.taskGeneration === undefined) {
      const instruction = typeof payload.instructionId === 'string' ? this.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', payload.instructionId) : undefined;
      payload.taskGeneration = instruction ? JSON.parse(instruction.payload).taskGeneration : this.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', owner, conversation.task_id)!.generation;
    }
    const context = (payload.contextAttachments as { id: string; data?: {runId?: string; scheduleId?: string} }[] | undefined)?.find(c => typeof c.data?.runId === 'string' && c.id === `schedule:${c.data.runId}`);
    const sourceCommandId = this.source.getStore()?.commandId ?? (typeof payload.resumedFrom === 'string' ? payload.resumedFrom : typeof payload.questionCommandId === 'string' ? payload.questionCommandId : undefined);
    const scheduleRunId = context && this.store.get<{id: string}>('SELECT id FROM schedule_runs WHERE owner=? AND id=? AND schedule_id=?', owner, context.data!.runId!, context.data!.scheduleId ?? '')?.id
      || (sourceCommandId ? this.store.get<{schedule_run_id: string | null}>('SELECT schedule_run_id FROM activity_runs WHERE owner=? AND command_id=?', owner, sourceCommandId)?.schedule_run_id : null);
    this.store.run('INSERT INTO activity_runs(command_id,owner,activity_id,conversation_id,task_id,schedule_run_id) VALUES(?,?,?,?,?,?)', commandId, owner, activityId, conversation.id, conversation.task_id, scheduleRunId ?? null);
  }
  recordActivity(owner: string, title: string, showInActivities: boolean) {
    const source = this.source.getStore();
    if (!source) throw new Error('无法确认当前工作来源');
    this.store.run('UPDATE activity_threads SET title=?,listed=? WHERE owner=? AND id=?', title, Number(showInActivities), owner, source.activityId);
    this.store.event(owner);
    return { activityId: source.activityId, title, showInActivities };
  }
  prepare(commandId: string, requestId: string) { this.store.run('UPDATE activity_runs SET request_id=? WHERE command_id=?', requestId, commandId); }
  consume(commandId: string, executionId: string) {
    const current = this.run(commandId);
    if (current && current.execution_id === executionId && current.status !== 'pending' &&
      !this.store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND execution_id=? AND status IN ('pending','running','waiting_for_input') AND rowid<(SELECT rowid FROM activity_runs WHERE command_id=?) LIMIT 1", current.conversation_id, executionId, commandId)) return;
    this.transaction(() => {
      if (!current?.execution_id) this.store.run("UPDATE commands SET error=NULL WHERE id=? AND status='sent' AND error IS NOT NULL", commandId);
      this.store.run("UPDATE activity_runs SET execution_id=?,status=CASE WHEN status='pending' THEN 'running' ELSE status END WHERE command_id=?", executionId, commandId);
      const run = this.run(commandId);
      if (run) this.store.run("UPDATE activity_runs SET status='steered' WHERE conversation_id=? AND execution_id=? AND status IN ('pending','running','waiting_for_input') AND rowid<(SELECT rowid FROM activity_runs WHERE command_id=?)", run.conversation_id, executionId, commandId);
    });
  }
  bind(conversationId: string, executionId: string, requestId?: string): Source {
    const run = this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND request_id=? AND (execution_id IS NULL OR execution_id=?)', conversationId, requestId ?? null, executionId)
      ?? this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND execution_id=? AND (request_id IS NULL OR request_id=?)', conversationId, executionId, requestId ?? null);
    if (!run || run.execution_id && run.execution_id !== executionId) throw new Error('无法确认工具所属执行，请重试');
    this.consume(run.command_id, executionId);
    return { activityId: run.activity_id, commandId: run.command_id };
  }
  resolve(conversation: ConversationRow, requestId?: string, executionId?: string): Source | undefined {
    const run = requestId
      ? this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND request_id=? AND (? IS NULL OR execution_id IS NULL OR execution_id=?) ORDER BY rowid DESC LIMIT 1', conversation.id, requestId, executionId ?? null, executionId ?? null)
      : executionId ? this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND execution_id=? ORDER BY rowid DESC LIMIT 1', conversation.id, executionId) : undefined;
    if (!run) return;
    if (executionId) this.consume(run.command_id, executionId);
    return { activityId: run.activity_id, commandId: run.command_id };
  }
  adopt(conversation: ConversationRow, evidence: {
    requestId?: string; executionId?: string; content?: string; prior?: Source; priorExecutionId?: string;
  }): Source | undefined {
    return this.transaction(() => {
      const { owner, id, task_id } = conversation;
      if (!this.store.conversation(id) || task_id && this.store.task(owner, task_id)?.status === 'stopping') return;
      const { requestId, executionId, content, prior, priorExecutionId } = evidence;
      const existing = this.resolve(conversation, requestId, executionId);
      if (existing || !requestId && !executionId) return existing;
      const previous = prior && this.store.get<CommandRow>('SELECT * FROM commands WHERE id=? AND owner=? AND conversation_id=?', prior.commandId, owner, id);
      const original = previous ? JSON.parse(previous.payload) : {};
      const record = () => this.store.command(owner, id, 'instruction', {
        content: content ?? original.content ?? '在 Blade 工作台继续对话',
        title: content?.slice(0, 60) || conversation.title,
        baObserved: true,
        ...(previous ? { activityId: prior.activityId, resumedFrom: previous.id, taskGeneration: original.taskGeneration,
          contextAttachments: original.contextAttachments, baPreviousCommand: previous.id } : {}),
        ...(priorExecutionId ? { baPreviousExecutions: [...new Set([priorExecutionId, ...(original.baPreviousExecutions ?? [])])] } : {}),
      });
      const commandId = prior ? this.source.run(prior, record) : this.source.exit(record);
      this.store.run("UPDATE commands SET status='sent' WHERE id=?", commandId);
      if (requestId) this.prepare(commandId, requestId);
      if (executionId) this.consume(commandId, executionId);
      if (task_id && ['stopped','succeeded','failed'].includes(this.store.task(owner, task_id)?.status ?? '')) {
        const generation = this.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', owner, task_id)?.generation;
        if (original.taskGeneration === undefined || original.taskGeneration === generation) this.store.setTask(owner, task_id, 'running');
      }
      return { activityId: this.run(commandId)!.activity_id, commandId };
    });
  }
  bindAnswer(conversationId: string, executionId: string, toolCallId: string) {
    const row = this.store.get<{ id: string }>("SELECT c.id FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE c.conversation_id=? AND c.kind='answer' AND json_extract(c.payload,'$.toolCallId')=? ORDER BY c.rowid DESC LIMIT 1", conversationId, toolCallId);
    if (!row) throw new Error('原生回答没有对应活动');
    this.store.run('UPDATE activity_runs SET execution_id=? WHERE command_id=?', executionId, row.id);
    return this.bind(conversationId, executionId);
  }
  /** Recovery commands retain a flat link to the actual input, within its owner/session. */
  inputCommand(owner: string, conversationId: string, commandId: string | undefined) {
    const command = commandId ? this.store.get<CommandRow>('SELECT * FROM commands WHERE owner=? AND conversation_id=? AND id=?', owner, conversationId, commandId) : undefined;
    const original = command?.kind === 'instruction' ? JSON.parse(command.payload).modelRecoveryFrom : undefined;
    return typeof original === 'string'
      ? this.store.get<CommandRow>('SELECT * FROM commands WHERE owner=? AND conversation_id=? AND id=?', owner, conversationId, original) : command;
  }
  /** Only BA's persisted recovery edge can create a continuation, never recency. */
  bindModelRecovery(conversationId: string, executionId: string, entries: LedgerEntry[], requestId?: string): Source {
    return this.transaction(() => {
      const chain: string[] = [];
      let current = executionId;
      let previous: Run | undefined;
      while (true) {
        const input = entries.findLast(e => e.kind === 'message' && e.message?.role === 'user' && e.input_run_id === current && e.client_request_id);
        previous = input
          ? this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND request_id=? AND (execution_id IS NULL OR execution_id=?)', conversationId, input.client_request_id!, current)
          : this.store.get<Run>('SELECT * FROM activity_runs WHERE conversation_id=? AND execution_id=? ORDER BY rowid DESC LIMIT 1', conversationId, current);
        if (previous) {
          this.consume(previous.command_id, current);
          break;
        }
        if (chain.includes(current)) throw new Error('模型恢复来源存在循环');
        const start = entries.find(e => e.kind === 'run_start' && e.run_id === current);
        if (!start?.model_recovery_from) throw new Error('工具执行来源没有对应活动');
        chain.push(current);
        current = start.model_recovery_from;
      }
      // Settle the exact failed predecessor even if its PA observer missed chatEnd.
      // A steer can put several inputs in one physical run; the last consumed
      // request owns the continuation, not the original request or latest activity.
      for (const next of chain.reverse()) {
        const end = entries.findLast(e => e.kind === 'run_end' && e.run_id === current);
        if (end?.status !== 'failed') throw new Error('模型恢复的原执行尚未失败');
        this.finish(previous.command_id, current, entries);
        const conversation = this.store.conversation(conversationId)!;
        const command = this.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', previous.command_id)!;
        const payload = JSON.parse(command.payload);
        const source: Source = { activityId: previous.activity_id, commandId: previous.command_id };
        const commandId: string = this.source.run(source, () => this.store.command(conversation.owner, conversationId, 'instruction', {
          activityId: previous!.activity_id, modelRecoveryFrom: payload.modelRecoveryFrom ?? previous!.command_id,
          resumedFrom: payload.resumedFrom ?? previous!.command_id,
          taskGeneration: payload.taskGeneration, contextAttachments: payload.contextAttachments,
          ...(payload.baObserved ? {
            baObserved: true, baPreviousExecutions: [...new Set([current, ...(payload.baPreviousExecutions ?? [])])],
          } : {}),
        }));
        // This records already-started work. It must never enter the input outbox.
        this.store.run("UPDATE commands SET status='sent' WHERE id=?", commandId);
        if (next === executionId && requestId) this.prepare(commandId, requestId);
        this.consume(commandId, next);
        previous = this.run(commandId)!;
        current = next;
      }
      return { activityId: previous!.activity_id, commandId: previous!.command_id };
    });
  }
  publish(owner: string, messageId: string) {
    const source = this.source.getStore();
    if (source) this.store.run('INSERT OR IGNORE INTO activity_publications VALUES(?,?,?,?)', messageId, owner, source.activityId, source.commandId);
  }
  run(commandId: string) { return this.store.get<Run>('SELECT * FROM activity_runs WHERE command_id=?', commandId); }
  finish(commandId: string, executionId: string, entries: LedgerEntry[]) {
    const run = this.run(commandId); if (!run) return;
    const end = entries.findLast(e => e.kind === 'run_end' && e.run_id === executionId);
    if (!end?.status) return;
    const inputs = this.store.all<{ request_id: string | null }>('SELECT request_id FROM activity_runs WHERE conversation_id=? AND execution_id=?', run.conversation_id, executionId);
    const requests = new Set(inputs.flatMap(input => input.request_id ? [input.request_id] : []));
    const initial = !!run.task_id || !run.request_id || entries.some(e => e.input_run_id === executionId && e.client_request_id === run.request_id && !e.run_id && e.message?.role === 'user');
    const tools = new Map<string, { description: string; status: string; at: string; detail: WorkToolDetail }>();
    const mcpAppEntries = new Map<string, { sourceId: string; title: string; height: number }>();
    for (const entry of entries) {
      if (entry.kind === 'tool_ui' && entry.data?.tool_call_id) {
        if (entry.input_run_id && entry.input_run_id !== executionId) continue;
        const ownerTool = tools.get(entry.data.tool_call_id);
        const ui = entry.data.ui;
        if (ownerTool && ui && typeof ui === 'object' && isMcpAppData(ui.mcpApp)) {
          mcpAppEntries.set(entry.data.tool_call_id, {
            sourceId: ui.mcpApp.sourceId,
            title: typeof ui.title === 'string' && ui.title.trim() ? ui.title.trim() : ownerTool.description,
            height: typeof ui.height === 'number' && ui.height > 0 ? ui.height : 320,
          });
        }
        continue;
      }
      if (entry.input_run_id !== executionId) continue;
      const belongs = entry.input_request_id
        ? entry.input_request_id === run.request_id || !run.request_id && !requests.has(entry.input_request_id)
        : initial;
      for (const call of belongs ? entry.message?.tool_calls ?? [] : []) {
        let args: unknown = call.function?.arguments;
        try { args = JSON.parse(call.function?.arguments ?? '{}'); } catch { /* Preserve malformed arguments for inspection. */ }
        const fields = args && typeof args === 'object' ? args as Record<string, unknown> : {};
        const name = call.function?.name ?? '工具调用';
        if (isMemoryTool(name)) continue;
        const publication = /(?:^|__)send_user_message$/.test(name);
        const description = publication ? '发布消息' : typeof fields.description === 'string' && fields.description.trim() ? fields.description.trim()
          : /(?:^|__)delegate_task$/.test(name) ? `委派任务${typeof fields.title === 'string' ? `：${fields.title}` : ''}`
          : /(?:^|__)submit_result$/.test(name) ? '提交结果'
          : /(?:^|__)append_task$/.test(name) ? '追加任务' : name;
        // Publication descriptions are internal rationale, not user task progress.
        if (publication && args && typeof args === 'object') { args = { ...fields }; delete (args as Record<string, unknown>).description; }
        tools.set(call.id, { description, status: 'running', at: entry.timestamp ?? new Date().toISOString(), detail: { name, arguments: args } });
      }
      const tool = entry.message?.tool_call_id ? tools.get(entry.message.tool_call_id) : undefined;
      // Result messages may omit input_request_id after steer. The call above
      // already established ownership; its tool_call_id is the result's source.
      if (tool) {
        tool.status = entry.message?._error ? 'error' : 'done';
        tool.detail.result = redactPushUrls(tool.detail.name, entry.message?.content ?? entry.result);
      }
    }
    this.transaction(() => {
      const owner = runOwner(this.store, commandId);
      const conv = this.store.get<{ ba_id: string | null }>('SELECT ba_id FROM conversations WHERE id=?', run.conversation_id);
      if (conv?.ba_id) {
        for (const [toolId, app] of mcpAppEntries) {
          const tool = tools.get(toolId);
          if (!tool) continue;
          tool.detail.mcpApp = this.store.upsertMcpAppCard(owner, {
            conversationId: run.conversation_id,
            baSessionId: conv.ba_id,
            toolCallId: toolId,
            sourceId: app.sourceId,
            title: app.title,
            height: app.height,
          });
        }
      }
      const payload = this.store.get<{payload: string}>('SELECT payload FROM commands WHERE id=?', commandId);
      const browserInput = payload && JSON.parse(payload.payload).baObserved === true;
      this.store.run('UPDATE activity_runs SET execution_id=?,status=?,output=?,result=? WHERE command_id=?', executionId, run.status === 'steered' ? 'interrupted' : end.status!, run.status === 'steered' ? '' : run.task_id && !browserInput ? end.structured_result?.result ?? '' : end.structured_result?.result ?? end.output ?? (end.status === 'failed' ? end.error ?? '执行失败' : ''), JSON.stringify(run.status === 'steered' ? {} : { ...end.structured_result, runtime_error: end.error }), commandId);
      for (const toolId of tools.keys()) this.store.run("INSERT OR IGNORE INTO activity_publications SELECT q.message_id,?, ?, ? FROM ask_user_questions q WHERE q.conversation_id=? AND q.tool_call_id=?", owner, run.activity_id, commandId, run.conversation_id, toolId);
      for (const [toolId, tool] of tools) this.store.run('INSERT INTO activity_steps(owner,command_id,tool_id,description,status,created_at,detail) VALUES(?,?,?,?,?,?,?) ON CONFLICT(command_id,tool_id) DO UPDATE SET status=excluded.status,description=excluded.description,detail=excluded.detail', owner, commandId, toolId, tool.description, tool.status === 'running' ? 'cancelled' : tool.status, tool.at, JSON.stringify(tool.detail));
    });
  }
  private runs(owner: string, activityId: string) {
    return this.store.all<Run & { delivery_status: string }>('SELECT r.*,c.status AS delivery_status FROM activity_runs r LEFT JOIN commands c ON c.id=r.command_id WHERE r.owner=? AND r.activity_id=? ORDER BY r.rowid', owner, activityId).map(r => ['cancelled','failed'].includes(r.delivery_status) ? { ...r, status: r.delivery_status === 'failed' ? 'failed' : 'interrupted', reported: 1 } : r);
  }
  private lastRun(runs: Run[]) {
    // Merged commands have no execution: their result is settled by the surviving input.
    const executed = runs.filter(r => r.status !== 'merged');
    return executed.filter(r => !r.task_id).at(-1) ?? executed.at(-1);
  }
  private status(runs: Run[]): TaskStatus {
    if (runs.some(r => active.has(r.status) || r.status === 'waiting_for_input' || !!r.task_id && !r.reported)) return runs.some(r => r.status === 'waiting_for_input') ? 'waiting' : 'running';
    const last = this.lastRun(runs);
    return last?.status === 'completed' ? 'succeeded' : last?.status === 'failed' ? 'failed' : 'stopped';
  }
  activity(owner: string, id: string): WorkActivity | undefined {
    const row = this.store.get<{ title: string; created_at: string; mod_source:string|null }>('SELECT t.*,s.source mod_source FROM activity_threads t LEFT JOIN mod_activity_sources s ON s.activity_id=t.id WHERE t.owner=? AND t.id=?', owner, id); if (!row) return;
    const runs = this.runs(owner, id);
    const status = this.status(runs);
    const publications = this.store.all<{ sequence: number; attachments: string }>('SELECT m.sequence,m.attachments FROM activity_publications p JOIN messages m ON m.id=p.message_id WHERE p.owner=? AND p.activity_id=? ORDER BY m.sequence', owner, id);
    const steps = this.steps(owner, id);
    return { id, title: row.title, ...(row.mod_source && row.mod_source !== 'null' ? {sourceMod:JSON.parse(row.mod_source)} : {}), status, markdown: runs.filter(r => r.output).map(r => `${r.task_id ? `### ${this.store.task(owner, r.task_id)?.title ?? '子任务'}\n\n` : ''}${r.output}`).join('\n\n'), taskIds: [...new Set(runs.flatMap(r => r.task_id ? [r.task_id] : []))], messageSequences: publications.map(p => p.sequence), fileIds: [...new Set(publications.flatMap(p => JSON.parse(p.attachments).map((f: { id: string }) => f.id)))], stepIds: steps.map(s => s.id), createdAt: row.created_at, updatedAt: row.created_at };
  }
  tasks(owner: string, activityId: string) {
    const activity = this.activity(owner, activityId); if (!activity) return [];
    return activity.taskIds.flatMap(taskId => {
      const task = this.store.task(owner, taskId); if (!task) return [];
      const runs = this.store.all<Run & { payload: string }>('SELECT r.*,c.payload FROM activity_runs r JOIN commands c ON c.id=r.command_id WHERE r.owner=? AND r.activity_id=? AND r.task_id=? ORDER BY r.rowid', owner, activityId, taskId);
      const last = this.lastRun(runs);
      const status: TaskStatus = runs.some(r => active.has(r.status)) ? 'running' : last?.status === 'waiting_for_input' ? 'waiting' : last?.status === 'completed' ? 'succeeded' : last?.status === 'failed' ? 'failed' : 'stopped';
      return [{ ...task, status, instruction: runs.map(r => String(JSON.parse(r.payload).content ?? '')).join('\n\n') }];
    });
  }
  directory(owner: string, offset = 0, limit = 50, query = '') {
    const total = this.store.get<{ n: number }>('SELECT count(*) n FROM activity_threads WHERE owner=? AND listed=1 AND title LIKE ?', owner, `%${query}%`)!.n;
    return { total, items: this.summaries(owner, offset, limit, query) };
  }
  summaries(owner: string, offset = 0, limit = 100, query = '', conversationId?: string) {
    const scope = conversationId ? 'EXISTS(SELECT 1 FROM activity_runs r WHERE r.activity_id=t.id AND r.conversation_id=?)' : 't.listed=1';
    return this.store.all<{ id: string; title: string; created_at: string; mod_source:string|null }>(`SELECT t.id,t.title,t.created_at,s.source mod_source FROM activity_threads t LEFT JOIN mod_activity_sources s ON s.activity_id=t.id WHERE t.owner=? AND ${scope} AND t.title LIKE ? ORDER BY t.created_at DESC,t.id LIMIT ? OFFSET ?`, owner, ...(conversationId ? [conversationId] : []), `%${query}%`, limit, offset).map(row => {
      const runs = this.runs(owner, row.id);
      return { id: row.id, title: row.title, ...(row.mod_source && row.mod_source !== 'null' ? {sourceMod:JSON.parse(row.mod_source)} : {}), titlePending: false, status: this.status(runs), taskIds: [...new Set(runs.flatMap(r => r.task_id ? [r.task_id] : []))], createdAt: row.created_at, updatedAt: row.created_at };
    });
  }
  steps(owner: string, activityId: string): WorkStep[] {
    return this.store.all<{ id: number; task_id: string | null; conversation_id: string; tool_id: string; tool_name: string | null; description: string; status: string; created_at: string }>("SELECT s.id,s.tool_id,s.description,s.status,s.created_at,r.task_id,r.conversation_id,json_extract(s.detail,'$.name') AS tool_name FROM activity_steps s JOIN activity_runs r ON r.command_id=s.command_id WHERE s.owner=? AND r.activity_id=? ORDER BY s.created_at,s.id", owner, activityId).map(r => ({ id: r.id, taskId: r.task_id, conversationId: r.conversation_id, toolId: r.tool_id, toolName: r.tool_name ?? undefined, description: r.description, completed: r.status !== 'running', createdAt: r.created_at }));
  }
  toolDetail(owner: string, activityId: string, stepId: number): WorkToolDetail | undefined {
    const row = this.store.get<{ detail: string }>('SELECT s.detail FROM activity_steps s JOIN activity_runs r ON r.command_id=s.command_id WHERE s.id=? AND s.owner=? AND r.owner=? AND r.activity_id=?', stepId, owner, owner, activityId);
    const detail = row ? JSON.parse(row.detail) as Partial<WorkToolDetail> : undefined;
    return typeof detail?.name === 'string' ? detail as WorkToolDetail : undefined;
  }
}
function runOwner(store: Store, commandId: string) { return store.get<{ owner: string }>('SELECT owner FROM activity_runs WHERE command_id=?', commandId)!.owner; }
