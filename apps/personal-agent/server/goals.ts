import { syncGoalFallback } from './schedules.js';
import { contextSummary } from './context-summary.js';
import { z } from 'zod';
import { Store, id, now } from './store.js';
import { TASK_LABELS, type Attachment, type Task } from '../shared/types.js';

export const goalFields = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000),
  deadline: z.iso.date().nullable(),
  status: z.enum(['active', 'paused', 'completed', 'archived']),
});
export const goalUpdateInput = goalFields.partial();
export const goalInput = goalFields.extend({
  description: goalFields.shape.description.default(''), deadline: goalFields.shape.deadline.default(null),
  status: goalFields.shape.status.default('active'),
});
export const goalOrigin = z.enum(['user', 'ai']).default('ai').describe('user 表示按用户明确要求，ai 表示 AI 主动决定。');
export const goalActivityInput = z.object({
  summary: z.string().trim().min(1).max(4000),
  taskIds: z.array(z.uuid()).max(20).default([]),
  messageSequences: z.array(z.number().int().positive()).max(20).default([]),
  fileIds: z.array(z.uuid()).max(20).default([]),
});
export const observationInput = z.object({
  title: z.string().trim().min(1).max(200),
  summary: goalActivityInput.shape.summary,
  sources: z.array(z.object({
    title: z.string().trim().min(1).max(500),
    url: z.url({ protocol: /^https?$/ }).optional(),
    checkedAt: z.iso.datetime(), publishedAt: z.iso.datetime().optional(),
  })).min(1).max(20),
  currentSummary: z.string().trim().min(1).max(1000).optional(),
});
export const actionResolution = z.object({
  status: z.enum(['dismissed', 'waiting', 'completed', 'failed']),
  summary: goalActivityInput.shape.summary,
  messageSequences: goalActivityInput.shape.messageSequences,
  fileIds: goalActivityInput.shape.fileIds,
  currentSummary: z.string().trim().min(1).max(1000).optional(),
});
export const goalContinuation = z.object({
  conclusion: z.string().trim().min(1).max(1000).describe('基于什么事实或结果，当前判断是什么；检查无变化时保留原结论'),
  nextStep: z.string().trim().min(1).max(1000).describe('下一步具体做什么；等待时说明条件满足后如何继续'),
  waitingFor: z.string().trim().min(1).max(1000).nullable().describe('等待的反馈、执行或用户决定；无需等待时为 null'),
  actionId: z.uuid().nullable().describe('相关原行动；无关联行动时为 null'),
});
export type GoalContinuation = z.output<typeof goalContinuation> & { checkedAt: string };
export const ACTION_ID_HINT = 'actionId 是本次目标行动的关联标识，用于把处理结果自动写回目标时间线。为本行动调用 delegate_task、append_task 或 goal_action_resolve 时原样传入；无关任务不要携带，无需向用户展示。';
export interface ActionAttempt {
  generation: number; task: Task; result: string | null; finishedAt: string | null;
  messageSequences: number[]; fileIds: string[];
}
export interface GoalAction {
  id: string; goal_id: string; observation_sequence: number | null; instruction: string;
  status: 'pending' | 'active' | z.output<typeof actionResolution>['status']; summary: string;
  event_sequence: number | null; created_at: string; updated_at: string;
  attempts: ActionAttempt[]; messageSequences: number[]; fileIds: string[];
  observation: { sequence: number; title: string; summary: string } | null;
  conclusions: { status: z.output<typeof actionResolution>['status']; summary: string; at: string }[];
}
interface GoalReferences extends Omit<z.output<typeof goalActivityInput>, 'summary'> {
  title?: string; sources?: z.output<typeof observationInput>['sources']; actionId?: string;
}
export interface Goal extends z.output<typeof goalInput> {
  id: string; created_at: string; updated_at: string;
  continuation: GoalContinuation | null;
  previous_continuation: GoalContinuation | null;
  last_modified_origin: 'user' | 'ai' | null;
  last_change: { origin: GoalSource['origin']; actor: GoalSource['actor']; at: string; summary: string; beforeStatus: Goal['status'] | null; status: Goal['status'] } | null;
  summary: string | null; summary_updated_at: string | null; summary_event_sequence: number | null;
}
export interface GoalSource {
  origin: 'user' | 'ai'; actor: 'user' | 'main' | 'display'; conversationId: string | null;
}
export interface GoalEvent {
  sequence: number; goalId: string; kind: 'change' | 'activity' | 'observation' | 'action'; summary: string;
  origin: 'user' | 'ai'; actor: GoalSource['actor']; at: string;
  before: z.output<typeof goalFields> | null; after: z.output<typeof goalFields> | null;
  tasks: Task[]; files: Attachment[]; messages: { sequence: number; preview: string }[];
  title: string | null; sources: z.output<typeof observationInput>['sources']; action: GoalAction | null;
}
const selectGoals = `SELECT g.id,g.title,g.description,g.deadline,g.status,g.created_at,g.updated_at,g.summary,g.summary_updated_at,g.summary_event_sequence,g.continuation,
  (SELECT origin FROM goal_events e WHERE e.owner=g.owner AND e.goal_id=g.id AND e.kind='change' ORDER BY sequence DESC LIMIT 1) last_modified_origin,
  (SELECT json_object('origin',e.origin,'actor',e.actor,'at',e.created_at,'summary',e.summary,
    'beforeStatus',json_extract(e.before_snapshot,'$.status'),'status',json_extract(e.after_snapshot,'$.status'))
    FROM goal_events e WHERE e.owner=g.owner AND e.goal_id=g.id AND e.kind='change' ORDER BY sequence DESC LIMIT 1) last_change FROM goals g`;

type GoalRow = Omit<Goal, 'continuation' | 'previous_continuation' | 'last_change'> & { continuation: string | null; last_change: string | null };
const readGoal = (row: GoalRow): Goal => {
  const continuation = row.continuation ? JSON.parse(row.continuation) as GoalContinuation : null;
  // Status is the current decision. Earlier plans remain evidence, not pending work after a goal ends.
  return { ...row, continuation: row.status === 'active' ? continuation : null,
    previous_continuation: row.status === 'active' ? null : continuation,
    last_change: row.last_change ? JSON.parse(row.last_change) as Goal['last_change'] : null };
};

const line = (value?: string | null) => value?.replace(/\s+/g, ' ').trim() || '无';
const goalStatusLabels = { active: '进行中', paused: '已暂停', completed: '已完成', archived: '已归档' };
export function goalSummary(goal: Goal): string[] {
  if (goal.status !== 'active') return [`### ${line(goal.title)}（${goalStatusLabels[goal.status]}）`, `- 编号：${goal.id}`, `- 截止：${line(goal.deadline)}`];
  return [`### ${line(goal.title)}`,
    `- 编号：${goal.id}`, `- 说明：${line(goal.description)}`, `- 截止：${line(goal.deadline)}`,
    `- 当前结论：${line(goal.continuation?.conclusion)}`, `- 下一步：${line(goal.continuation?.nextStep)}`,
    `- 在等：${line(goal.continuation?.waitingFor)}`];
}

// The directory answers which goals exist; prior progress is read only with explicit historical scope.
export function goalDirectoryEntry(goal: Goal) {
  return { id: goal.id, title: goal.title, status: goal.status, deadline: goal.deadline, last_change: goal.last_change };
}
export function goalRecord(goal: Goal, scope = 'live') {
  if (goal.status === 'active') return goal;
  if (scope !== 'history') return goalDirectoryEntry(goal);
  return { ...goalDirectoryEntry(goal), created_at: goal.created_at, updated_at: goal.updated_at,
    history_before_latest_decision: { description: goal.description, summary: goal.summary, continuation: goal.previous_continuation } };
}

export class Goals {
  constructor(private store: Store) {}
  context(owner: string) {
    const tasks = this.store.all<Pick<Task, 'id' | 'title' | 'status' | 'goalId'>>(`SELECT t.id,t.title,t.status,t.goal_id AS goalId FROM tasks t
      JOIN conversations c ON c.id=t.requester_conversation_id WHERE t.owner=? AND c.owner=t.owner AND c.role='main'
      AND t.status IN ('queued','running','waiting','stopping') ORDER BY t.created_at,t.id`, owner);
    const allGoals = this.list(owner, true);
    const goals = allGoals.filter(goal => goal.status === 'active' || tasks.some(task => task.goalId === goal.id));
    const work = (task: typeof tasks[number]) => `${line(task.title)}（${task.id}，${TASK_LABELS[task.status]}）`;
    const lines = ['## 目标状态（与目标页相同）',
      `- 关注中：${allGoals.filter(goal => goal.status === 'active').length} 个`,
      `- 已完成：${allGoals.filter(goal => goal.status === 'completed').length} 个`,
      `- 已暂停：${allGoals.filter(goal => goal.status === 'paused').length} 个`,
      `- 已归档：${allGoals.filter(goal => goal.status === 'archived').length} 个`,
      '', `## 关注中的目标与仍有在途工作的目标（${goals.length} 个）`, ''];
    if (!goals.length) lines.push('无', '');
    for (const goal of goals) {
      const own = tasks.filter(task => task.goalId === goal.id);
      lines.push(...goalSummary(goal),
        `- 进行中的工作：${own.length ? '' : '无'}`, ...own.map(task => `  - ${work(task)}`), '');
    }
    const shown = new Set(goals.map(goal => goal.id));
    const inactive = allGoals.filter(goal => !shown.has(goal.id));
    lines.push('## 其余目标的当前状态', ...(inactive.length ? inactive.map(goal => `- ${line(goal.title)}（${goal.id}）：${goalStatusLabels[goal.status]}`) : ['无']), '');
    const independent = tasks.filter(task => !task.goalId);
    lines.push('## 不属于目标的工作', ...(independent.length ? independent.map(task => `- ${work(task)}`) : ['无']));
    return { id: 'pa:current-matters', label: '当前事项', content: contextSummary(lines.join('\n'),
      '完整目标目录用 query_work_records(kind="goals", offset=0, limit=20) 分页查询，目标详情用 kind="goal" 和目标编号查询；在途工作用 kind="directory" 查询。'), update_format: 'diff' as const };
  }
  list(owner: string, includeArchived = false): Goal[] {
    return this.store.all<GoalRow>(`${selectGoals} WHERE g.owner=? ${includeArchived ? '' : "AND g.status<>'archived'"} ORDER BY g.created_at,g.id`, owner).map(readGoal);
  }
  get(owner: string, goalId: string): Goal {
    const goal = this.store.get<GoalRow>(`${selectGoals} WHERE g.owner=? AND g.id=?`, owner, goalId);
    if (!goal) throw new Error('目标不存在');
    return readGoal(goal);
  }
  continue(owner: string, goalId: string, value: z.input<typeof goalContinuation>) {
    this.get(owner, goalId);
    const input = goalContinuation.parse(value);
    if (input.actionId && this.action(owner, input.actionId).goal_id !== goalId) throw new Error('关联行动不属于当前目标');
    this.store.run('UPDATE goals SET continuation=? WHERE owner=? AND id=?', JSON.stringify({ ...input, checkedAt: now() }), owner, goalId);
    syncGoalFallback(this.store, owner, goalId, this.get(owner, goalId).status === 'active' && !input.waitingFor);
    this.store.event(owner, 'goals');
    return this.get(owner, goalId);
  }
  // Tool mutations share one transaction with their audit and idempotency receipt.
  create(owner: string, value: z.input<typeof goalInput>, source: GoalSource, reason: string): Goal {
    if (!this.store.inTransaction) return this.store.transaction(() => this.create(owner, value, source, reason));
    const input = goalInput.parse(value), goalId = id(), stamp = now();
    z.string().trim().min(1).max(4000).parse(reason);
    this.store.run('INSERT INTO goals(id,owner,title,description,deadline,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', goalId, owner, input.title, input.description, input.deadline, input.status, stamp, stamp);
    this.record(owner, goalId, 'change', source, reason, null, input);
    syncGoalFallback(this.store, owner, goalId, input.status === 'active');
    return this.get(owner, goalId);
  }
  update(owner: string, goalId: string, patch: z.input<typeof goalUpdateInput>, source: GoalSource, reason: string): Goal {
    if (!this.store.inTransaction) return this.store.transaction(() => this.update(owner, goalId, patch, source, reason));
    z.string().trim().min(1).max(4000).parse(reason);
    const old = this.get(owner, goalId), before = goalFields.parse(old);
    const input = goalInput.parse({ ...old, ...goalUpdateInput.parse(patch) });
    if (JSON.stringify(before) === JSON.stringify(input)) return old;
    this.store.run('UPDATE goals SET title=?,description=?,deadline=?,status=?,updated_at=? WHERE owner=? AND id=?', input.title, input.description, input.deadline, input.status, now(), owner, goalId);
    this.record(owner, goalId, 'change', source, reason, before, input);
    syncGoalFallback(this.store, owner, goalId, input.status === 'active' && !old.continuation?.waitingFor);
    return this.get(owner, goalId);
  }
  log(owner: string, goalId: string, value: z.input<typeof goalActivityInput>, source: GoalSource) {
    if (source.actor !== 'display') throw new Error('目标进展由展示智能体整理');
    this.get(owner, goalId);
    const input = goalActivityInput.parse(value);
    this.validateReferences(owner, input);
    const linked = this.store.all<{ id: string; task_id: string; event_sequence: number }>(`SELECT a.id,t.task_id,a.event_sequence FROM goal_action_tasks t JOIN goal_actions a ON a.id=t.action_id JOIN tasks current ON current.id=t.task_id AND current.generation=t.generation
      WHERE a.owner=? AND a.goal_id=? AND t.task_id IN (SELECT value FROM json_each(?)) AND a.event_sequence IS NOT NULL`, owner, goalId, JSON.stringify(input.taskIds));
    if (linked.length) {
      const actions = [...new Set(linked.map(link => link.id))].map(actionId => this.action(owner, actionId));
      if (input.taskIds.some(taskId => !linked.some(link => link.task_id === taskId)) ||
          input.messageSequences.some(sequence => !actions.some(action => action.messageSequences.includes(sequence))) ||
          input.fileIds.some(fileId => !actions.some(action => action.fileIds.includes(fileId)))) throw new Error('目标进展混合了已关联行动和新增事实，请移除已有行动引用，将新增事实单独提交');
      return { sequence: linked[0].event_sequence, skipped: true };
    }
    return this.record(owner, goalId, 'activity', source, input.summary, null, null, { taskIds: input.taskIds, messageSequences: input.messageSequences, fileIds: input.fileIds });
  }
  private validateReferences(owner: string, refs: z.output<typeof goalActivityInput>) {
    for (const taskId of refs.taskIds) if (!this.store.task(owner, taskId)) throw new Error('关联任务不存在');
    for (const sequence of refs.messageSequences) if (!this.store.get('SELECT id FROM messages WHERE owner=? AND sequence=?', owner, sequence)) throw new Error('关联消息不存在');
    for (const fileId of refs.fileIds) if (!this.store.file(owner, fileId)) throw new Error('关联文件不存在');
  }
  observe(owner: string, goalId: string, value: z.input<typeof observationInput>, conversationId: string) {
    if (this.get(owner, goalId).status !== 'active') throw new Error('目标已暂停或结束，无需新增观察');
    const input = observationInput.parse(value);
    const event = this.record(owner, goalId, 'observation', { origin: 'ai', actor: 'main', conversationId }, input.summary, null, null,
      { taskIds: [], messageSequences: [], fileIds: [], title: input.title, sources: input.sources });
    if (input.currentSummary) this.summarize(owner, goalId, input.currentSummary, event.sequence);
    return event;
  }
  requestAction(owner: string, goalId: string, instruction: string, observationSequence?: number) {
    if (this.get(owner, goalId).status !== 'active') throw new Error('目标已暂停或结束，无需新增行动');
    if (observationSequence !== undefined && !this.store.get("SELECT sequence FROM goal_events WHERE owner=? AND goal_id=? AND sequence=? AND kind='observation'", owner, goalId, observationSequence)) throw new Error('来源观察不属于当前目标');
    const actionId = id();
    const at = now();
    this.store.run('INSERT INTO goal_actions(id,owner,goal_id,observation_sequence,instruction,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', actionId, owner, goalId, observationSequence ?? null, z.string().trim().min(1).max(64000).parse(instruction), at, at);
    return this.action(owner, actionId);
  }
  action(owner: string, actionId: string): GoalAction {
    const row = this.store.get<Omit<GoalAction, 'attempts' | 'messageSequences' | 'fileIds' | 'observation' | 'conclusions'> & { refs: string }>('SELECT * FROM goal_actions WHERE owner=? AND id=?', owner, actionId);
    if (!row) throw new Error('目标行动不存在');
    const attempts = this.store.all<{ snapshot: string; task_id: string; generation: number }>('SELECT * FROM goal_action_tasks WHERE owner=? AND action_id=? ORDER BY rowid', owner, actionId).map(link => {
      const attempt = JSON.parse(link.snapshot) as ActionAttempt;
      const current = this.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', owner, link.task_id);
      if (!attempt.finishedAt && current?.generation === link.generation) attempt.task = this.store.task(owner, link.task_id)!;
      return attempt;
    });
    const refs = JSON.parse(row.refs) as { messageSequences?: number[]; fileIds?: string[]; conclusions?: GoalAction['conclusions'] };
    const observation = row.observation_sequence ? this.store.get<{ sequence: number; title: string; summary: string }>("SELECT sequence,json_extract(refs,'$.title') title,summary FROM goal_events WHERE owner=? AND goal_id=? AND sequence=?", owner, row.goal_id, row.observation_sequence) : null;
    const { refs: _refs, ...action } = row;
    return { ...action, attempts, observation: observation ?? null, conclusions: refs.conclusions ?? [], messageSequences: [...new Set([...(refs.messageSequences ?? []), ...attempts.flatMap(a => a.messageSequences)])], fileIds: [...new Set([...(refs.fileIds ?? []), ...attempts.flatMap(a => a.fileIds)])] };
  }
  actions(owner: string, goalId: string, offset = 0, limit = 20) {
    this.get(owner, goalId);
    const rows = this.store.all<{ id: string }>('SELECT id FROM goal_actions WHERE owner=? AND goal_id=? ORDER BY created_at DESC,id LIMIT ? OFFSET ?', owner, goalId, limit + 1, offset);
    return { items: rows.slice(0, limit).map(row => this.action(owner, row.id)), nextOffset: rows.length > limit ? offset + limit : null };
  }
  taskActionId(owner: string, taskId: string) {
    return this.store.get<{ action_id: string }>('SELECT a.action_id FROM goal_action_tasks a JOIN tasks t ON t.id=a.task_id AND t.generation=a.generation WHERE a.owner=? AND a.task_id=?', owner, taskId)?.action_id;
  }
  bindAction(owner: string, actionId: string, taskId: string, conversationId: string) {
    const action = this.action(owner, actionId);
    if (this.get(owner, action.goal_id).status !== 'active') throw new Error('目标已暂停或结束，无需安排新执行');
    if (action.status === 'dismissed') throw new Error('已不采纳的行动不能安排执行');
    const task = this.store.task(owner, taskId);
    if (!task) throw new Error('关联任务不存在');
    if (task.goalId && task.goalId !== action.goal_id) throw new Error('工作属于其他目标');
    this.store.run('UPDATE tasks SET goal_id=? WHERE owner=? AND id=?', action.goal_id, owner, taskId);
    task.goalId = action.goal_id;
    const generation = this.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE owner=? AND id=?', owner, taskId)!.generation;
    const messageAfter = this.store.get<{ n: number }>('SELECT coalesce(max(sequence),0) n FROM messages WHERE owner=?', owner)!.n;
    const snapshot: ActionAttempt = { task, generation, result: null, finishedAt: null, messageSequences: [], fileIds: [] };
    this.store.run('INSERT INTO goal_action_tasks(owner,action_id,task_id,generation,message_after,snapshot) VALUES(?,?,?,?,?,?)', owner, actionId, taskId, generation, messageAfter, JSON.stringify(snapshot));
    this.store.run("UPDATE goal_actions SET status='active',summary='',updated_at=? WHERE owner=? AND id=?", now(), owner, actionId);
    this.publishAction(owner, actionId, conversationId);
    return { actionId, hint: ACTION_ID_HINT };
  }
  private publishAction(owner: string, actionId: string, conversationId: string | null) {
    const action = this.action(owner, actionId);
    if (!action.event_sequence) {
      const event = this.record(owner, action.goal_id, 'action', { origin: 'ai', actor: 'main', conversationId }, action.instruction.slice(0, 4000), null, null,
        { taskIds: [], messageSequences: [], fileIds: [], actionId });
      this.store.run('UPDATE goal_actions SET event_sequence=? WHERE owner=? AND id=?', event.sequence, owner, actionId);
    }
    this.store.event(owner, 'goals');
  }
  resolveAction(owner: string, actionId: string, value: z.input<typeof actionResolution>, conversationId: string) {
    const action = this.action(owner, actionId);
    const input = actionResolution.parse(value);
    this.validateReferences(owner, { ...input, taskIds: [] });
    if (input.status === 'dismissed' && action.event_sequence) throw new Error('已开展的行动请如实提交结果，不能隐藏为不采纳');
    if (['completed', 'failed', 'dismissed'].includes(input.status) && action.attempts.some(a => !a.finishedAt)) throw new Error('关联执行尚未结束，请等待真实结果');
    this.store.run('UPDATE goal_actions SET status=?,summary=?,refs=?,updated_at=? WHERE owner=? AND id=?', input.status, input.summary,
      JSON.stringify({ messageSequences: [...new Set([...action.messageSequences, ...input.messageSequences])], fileIds: [...new Set([...action.fileIds, ...input.fileIds])],
        conclusions: [...action.conclusions, { status: input.status, summary: input.summary, at: now() }] }), now(), owner, actionId);
    if (input.status !== 'dismissed') {
      this.publishAction(owner, actionId, conversationId);
      if (input.currentSummary) this.summarize(owner, action.goal_id, input.currentSummary, this.action(owner, actionId).event_sequence!);
    }
    return this.action(owner, actionId);
  }
  finishActionTask(owner: string, taskId: string, generation: number, result: string, status: 'succeeded' | 'failed' | 'stopped', error: string | null = null, publications?: { messageSequences: number[]; fileIds: string[] }) {
    const link = this.store.get<{ action_id: string; snapshot: string; message_after: number }>('SELECT * FROM goal_action_tasks WHERE owner=? AND task_id=? AND generation=?', owner, taskId, generation);
    if (!link) return;
    const attempt = JSON.parse(link.snapshot) as ActionAttempt;
    if (attempt.finishedAt) return;
    const messages = publications ? [] : this.store.all<{ sequence: number; attachments: string }>('SELECT sequence,attachments FROM messages WHERE owner=? AND source=(SELECT id FROM conversations WHERE owner=? AND task_id=?) AND sequence>? ORDER BY sequence', owner, owner, taskId, link.message_after);
    const finished: ActionAttempt = { ...attempt, task: { ...attempt.task, status, error, updatedAt: now() }, result, finishedAt: now(),
      messageSequences: publications?.messageSequences ?? messages.map(m => m.sequence), fileIds: publications?.fileIds ?? [...new Set(messages.flatMap(m => (JSON.parse(m.attachments) as Attachment[]).map(f => f.id)))] };
    this.store.run('UPDATE goal_action_tasks SET snapshot=? WHERE owner=? AND task_id=? AND generation=?', JSON.stringify(finished), owner, taskId, generation);
    this.store.run('UPDATE goal_actions SET updated_at=? WHERE owner=? AND id=?', now(), owner, link.action_id);
    this.store.event(owner, 'goals');
    return { actionId: link.action_id, hint: ACTION_ID_HINT };
  }
  summarize(owner: string, goalId: string, summary: string, sequence: number) {
    this.get(owner, goalId);
    const text = z.string().trim().min(1).max(1000).parse(summary);
    if (!this.store.get('SELECT sequence FROM goal_events WHERE owner=? AND goal_id=? AND sequence=?', owner, goalId, sequence)) throw new Error('摘要依据不属于当前目标');
    this.store.run('UPDATE goals SET summary=?,summary_updated_at=?,summary_event_sequence=? WHERE owner=? AND id=? AND (summary IS NOT ? OR summary_event_sequence IS NOT ?)', text, now(), sequence, owner, goalId, text, sequence);
    this.store.event(owner, 'goals');
  }
  artifacts(owner: string, goalId: string): Attachment[] {
    this.get(owner, goalId);
    const rows = this.store.all<{ file_id: string }>(`SELECT r.value file_id FROM goal_events e,json_each(e.refs,'$.fileIds') r WHERE e.owner=? AND e.goal_id=?
      UNION SELECT r.value FROM goal_actions a,json_each(a.refs,'$.fileIds') r WHERE a.owner=? AND a.goal_id=? AND a.event_sequence IS NOT NULL
      UNION SELECT r.value FROM goal_action_tasks t JOIN goal_actions a ON a.id=t.action_id JOIN json_each(t.snapshot,'$.fileIds') r
        WHERE a.owner=? AND a.goal_id=? AND a.event_sequence IS NOT NULL
      UNION SELECT json_extract(f.value,'$.id') FROM activity_publications p JOIN messages m ON m.id=p.message_id
        JOIN commands c ON c.id=p.command_id JOIN json_each(m.attachments) f
        WHERE p.owner=? AND (json_extract(c.payload,'$.goalId')=? OR (
          EXISTS(SELECT 1 FROM activity_runs r JOIN tasks t ON t.id=r.task_id WHERE r.activity_id=p.activity_id AND t.goal_id=?)
          AND NOT EXISTS(SELECT 1 FROM activity_runs r JOIN tasks t ON t.id=r.task_id WHERE r.activity_id=p.activity_id AND t.goal_id IS NOT ?)))`, owner, goalId, owner, goalId, owner, goalId, owner, goalId, goalId, goalId);
    return rows.flatMap(row => this.store.file(owner, row.file_id) ?? []);
  }
  private record(owner: string, goalId: string, kind: GoalEvent['kind'], source: GoalSource, summary: string, before: GoalEvent['before'], after: GoalEvent['after'], references: GoalReferences = { taskIds: [], messageSequences: [], fileIds: [] }) {
    const text = z.string().trim().min(1).max(4000).parse(summary);
    const origin = source.actor === 'user' ? 'user' : source.actor === 'main' ? source.origin : 'ai';
    const result = this.store.run('INSERT INTO goal_events(owner,goal_id,kind,origin,actor,conversation_id,summary,before_snapshot,after_snapshot,refs,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', owner, goalId, kind, origin, source.actor, source.conversationId, text, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, JSON.stringify(references), now());
    const sequence = Number(result.lastInsertRowid);
    if (kind === 'change' && source.actor === 'user') this.store.uiEvents.record(owner, null, { goalEvent: sequence });
    if (kind === 'change') this.store.work.record(owner, `goal:${goalId}`, 'goal', { goalId, title: after!.title, status: after!.status, origin, summary: text, before, after, eventSequence: sequence });
    this.store.event(owner, 'goals');
    return { sequence };
  }
  timeline(owner: string, goalId: string, before = Number.MAX_SAFE_INTEGER, limit = 20) {
    this.get(owner, goalId);
    const rows = this.store.all<{ sequence: number; kind: GoalEvent['kind']; origin: GoalSource['origin']; actor: GoalSource['actor']; summary: string; before_snapshot: string | null; after_snapshot: string | null; refs: string; created_at: string }>('SELECT * FROM goal_events WHERE owner=? AND goal_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?', owner, goalId, before, limit + 1);
    const items: GoalEvent[] = rows.slice(0, limit).map(row => {
      const refs = JSON.parse(row.refs) as GoalReferences;
      const action = refs.actionId ? this.action(owner, refs.actionId) : null;
      return { sequence: row.sequence, goalId, kind: row.kind, origin: row.origin, actor: row.actor, summary: row.summary, at: row.created_at,
        title: refs.title ?? null, sources: refs.sources ?? [], action,
        before: row.before_snapshot ? JSON.parse(row.before_snapshot) : null, after: row.after_snapshot ? JSON.parse(row.after_snapshot) : null,
        tasks: action ? [] : refs.taskIds.flatMap(taskId => this.store.task(owner, taskId) ?? []),
        files: (action?.fileIds ?? refs.fileIds).flatMap(fileId => this.store.file(owner, fileId) ?? []),
        messages: (action?.messageSequences ?? refs.messageSequences).flatMap(sequence => {
          const message = this.store.get<{ content: string }>('SELECT content FROM messages WHERE owner=? AND sequence=?', owner, sequence);
          return message ? [{ sequence, preview: Array.from(message.content).slice(0, 500).join('') + (Array.from(message.content).length > 500 ? '…' : '') }] : [];
        }),
      };
    });
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null };
  }
}
