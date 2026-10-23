import { z } from 'zod';
import { Store, id, now } from './store.js';
import type { Attachment, Task } from '../shared/types.js';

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
export const goalOrigin = z.enum(['user', 'ai']).default('ai').describe('user 表示按用户明确要求，ai 表示 AI 主动决定；主动助理始终记为 ai。');
export const goalActivityInput = z.object({
  summary: z.string().trim().min(1).max(4000),
  taskIds: z.array(z.uuid()).max(20).default([]),
  messageSequences: z.array(z.number().int().positive()).max(20).default([]),
  fileIds: z.array(z.uuid()).max(20).default([]),
});
export interface Goal extends z.output<typeof goalInput> {
  id: string; created_at: string; updated_at: string;
  last_modified_origin: 'user' | 'ai' | null;
  summary: string | null; summary_updated_at: string | null; summary_event_sequence: number | null;
}
export interface GoalSource {
  origin: 'user' | 'ai'; actor: 'main' | 'proactive' | 'display'; conversationId: string | null;
}
export interface GoalEvent {
  sequence: number; goalId: string; kind: 'change' | 'activity'; summary: string;
  origin: 'user' | 'ai'; actor: 'main' | 'proactive' | 'display'; at: string;
  before: z.output<typeof goalFields> | null; after: z.output<typeof goalFields> | null;
  tasks: Task[]; files: Attachment[]; messages: { sequence: number; preview: string }[];
}
const selectGoals = `SELECT g.id,g.title,g.description,g.deadline,g.status,g.created_at,g.updated_at,g.summary,g.summary_updated_at,g.summary_event_sequence,
  (SELECT origin FROM goal_events e WHERE e.owner=g.owner AND e.goal_id=g.id AND e.kind='change' ORDER BY sequence DESC LIMIT 1) last_modified_origin FROM goals g`;

export class Goals {
  constructor(private store: Store) {}
  list(owner: string, includeArchived = false): Goal[] {
    return this.store.all<Goal>(`${selectGoals} WHERE g.owner=? ${includeArchived ? '' : "AND g.status<>'archived'"} ORDER BY g.created_at,g.id`, owner);
  }
  get(owner: string, goalId: string): Goal {
    const goal = this.store.get<Goal>(`${selectGoals} WHERE g.owner=? AND g.id=?`, owner, goalId);
    if (!goal) throw new Error('目标不存在');
    return goal;
  }
  // Tool mutations share one transaction with their audit and idempotency receipt.
  create(owner: string, value: z.input<typeof goalInput>, source: GoalSource, reason: string) {
    const input = goalInput.parse(value), goalId = id(), stamp = now();
    z.string().trim().min(1).max(4000).parse(reason);
    this.store.run('INSERT INTO goals(id,owner,title,description,deadline,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', goalId, owner, input.title, input.description, input.deadline, input.status, stamp, stamp);
    this.record(owner, goalId, 'change', source, reason, null, input);
    return this.get(owner, goalId);
  }
  update(owner: string, goalId: string, patch: z.input<typeof goalUpdateInput>, source: GoalSource, reason: string) {
    z.string().trim().min(1).max(4000).parse(reason);
    const old = this.get(owner, goalId), before = goalFields.parse(old);
    const input = goalInput.parse({ ...old, ...goalUpdateInput.parse(patch) });
    if (JSON.stringify(before) === JSON.stringify(input)) return old;
    this.store.run('UPDATE goals SET title=?,description=?,deadline=?,status=?,updated_at=? WHERE owner=? AND id=?', input.title, input.description, input.deadline, input.status, now(), owner, goalId);
    this.record(owner, goalId, 'change', source, reason, before, input);
    return this.get(owner, goalId);
  }
  log(owner: string, goalId: string, value: z.input<typeof goalActivityInput>, source: GoalSource) {
    if (source.actor !== 'display') throw new Error('目标进展由展示智能体整理');
    this.get(owner, goalId);
    const input = goalActivityInput.parse(value);
    for (const taskId of input.taskIds) if (!this.store.task(owner, taskId)) throw new Error('关联任务不存在');
    for (const sequence of input.messageSequences) if (!this.store.get('SELECT id FROM messages WHERE owner=? AND sequence=?', owner, sequence)) throw new Error('关联消息不存在');
    for (const fileId of input.fileIds) if (!this.store.file(owner, fileId)) throw new Error('关联文件不存在');
    return this.record(owner, goalId, 'activity', source, input.summary, null, null, { taskIds: input.taskIds, messageSequences: input.messageSequences, fileIds: input.fileIds });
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
    const rows = this.store.all<{ file_id: string }>(`SELECT DISTINCT r.value file_id FROM goal_events e,json_each(e.refs,'$.fileIds') r WHERE e.owner=? AND e.goal_id=? ORDER BY e.sequence DESC`, owner, goalId);
    return rows.flatMap(row => this.store.file(owner, row.file_id) ?? []);
  }
  private record(owner: string, goalId: string, kind: GoalEvent['kind'], source: GoalSource, summary: string, before: GoalEvent['before'], after: GoalEvent['after'], references = { taskIds: [] as string[], messageSequences: [] as number[], fileIds: [] as string[] }) {
    const text = z.string().trim().min(1).max(4000).parse(summary);
    const origin = source.actor === 'main' ? source.origin : 'ai';
    const result = this.store.run('INSERT INTO goal_events(owner,goal_id,kind,origin,actor,conversation_id,summary,before_snapshot,after_snapshot,refs,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', owner, goalId, kind, origin, source.actor, source.conversationId, text, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, JSON.stringify(references), now());
    const sequence = Number(result.lastInsertRowid);
    if (kind === 'change') this.store.work.record(owner, `goal:${goalId}`, 'goal', { goalId, title: after!.title, status: after!.status, origin, summary: text, before, after, eventSequence: sequence });
    this.store.event(owner, 'goals');
    return { sequence };
  }
  timeline(owner: string, goalId: string, before = Number.MAX_SAFE_INTEGER, limit = 20) {
    this.get(owner, goalId);
    const rows = this.store.all<{ sequence: number; kind: GoalEvent['kind']; origin: GoalSource['origin']; actor: GoalSource['actor']; summary: string; before_snapshot: string | null; after_snapshot: string | null; refs: string; created_at: string }>('SELECT * FROM goal_events WHERE owner=? AND goal_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?', owner, goalId, before, limit + 1);
    const items: GoalEvent[] = rows.slice(0, limit).map(row => {
      const refs = JSON.parse(row.refs) as z.output<typeof goalActivityInput>;
      return { sequence: row.sequence, goalId, kind: row.kind, origin: row.origin, actor: row.actor, summary: row.summary, at: row.created_at,
        before: row.before_snapshot ? JSON.parse(row.before_snapshot) : null, after: row.after_snapshot ? JSON.parse(row.after_snapshot) : null,
        tasks: refs.taskIds.flatMap(taskId => this.store.task(owner, taskId) ?? []),
        files: refs.fileIds.flatMap(fileId => this.store.file(owner, fileId) ?? []),
        messages: refs.messageSequences.flatMap(sequence => {
          const message = this.store.get<{ content: string }>('SELECT content FROM messages WHERE owner=? AND sequence=?', owner, sequence);
          return message ? [{ sequence, preview: Array.from(message.content).slice(0, 500).join('') + (Array.from(message.content).length > 500 ? '…' : '') }] : [];
        }),
      };
    });
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null };
  }
}
