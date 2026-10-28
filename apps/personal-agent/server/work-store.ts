import { randomUUID, createHash } from 'node:crypto';
import type { Store } from './store.js';
import type { WorkActivity, WorkStep, WorkToolDetail, TaskStatus } from '../shared/types.js';

export const DISPLAY_RECORD_FILTER = "kind<>'proactive' AND NOT (kind='step' AND coalesce(json_extract(data,'$.actor'),'')='proactive')";
export interface WorkRecord { sequence: number; kind: 'message' | 'step' | 'task' | 'goal' | 'proactive'; step_ref?: number; at: string; data: string }
export interface DisplayState { owner: string; conversation_id: string | null; cursor: number; batch_id: string | null; through: number; started_at: number; command_id: string | null }
export interface ActivityInput { id?: string; title: string; markdown: string; status: TaskStatus; taskIds: string[]; messageSequences: number[]; stepIds: number[]; fileIds: string[] }

/** Product observations, independent of Debug's storage and internal prompts. */
export class WorkStore {
  constructor(readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS work_records(sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL,source TEXT NOT NULL,revision TEXT NOT NULL,kind TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS work_record_owner ON work_records(owner,sequence);
      CREATE INDEX IF NOT EXISTS work_record_source ON work_records(owner,source,sequence DESC);
      CREATE TABLE IF NOT EXISTS work_activities(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,markdown TEXT NOT NULL,status TEXT NOT NULL,refs TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS work_activity_owner ON work_activities(owner,updated_at DESC);
      CREATE TABLE IF NOT EXISTS display_state(owner TEXT PRIMARY KEY,conversation_id TEXT,cursor INTEGER NOT NULL DEFAULT 0,batch_id TEXT,through INTEGER NOT NULL DEFAULT 0,started_at INTEGER NOT NULL DEFAULT 0,command_id TEXT);
    `);
  }
  record(owner: string, source: string, kind: WorkRecord['kind'], value: unknown, at = new Date().toISOString()) {
    const data = JSON.stringify(value), revision = createHash('sha256').update(data).digest('hex');
    if (this.store.get<{ revision: string }>('SELECT revision FROM work_records WHERE owner=? AND source=? ORDER BY sequence DESC LIMIT 1', owner, source)?.revision === revision) return;
    this.store.run('INSERT INTO work_records(owner,source,revision,kind,at,data) VALUES(?,?,?,?,?,?)', owner, source, revision, kind, at, data);
  }
  task(owner: string, taskId: string) {
    const task = this.store.task(owner, taskId);
    if (task) this.record(owner, `task:${taskId}`, 'task', { taskId, title: task.title, status: task.status });
  }
  steps(owner: string, conversationId: string, tools: { id: string; arguments: unknown; status: string }[]) {
    const conversation = this.store.conversation(conversationId);
    if (!conversation || !['main', 'worker'].includes(conversation.role)) return;
    for (const tool of tools) {
      let args = tool.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { continue; } }
      const description = (args as { description?: unknown } | null)?.description;
      if (typeof description !== 'string' || !description.trim()) continue;
      this.record(owner, `tool:${conversationId}:${tool.id}`, 'step', { description, status: tool.status, taskId: conversation.task_id, actor: conversation.role, conversationId });
    }
  }
  state(owner: string): DisplayState {
    this.store.run('INSERT OR IGNORE INTO display_state(owner,started_at) VALUES(?,?)', owner, Date.now());
    return this.store.get<DisplayState>('SELECT * FROM display_state WHERE owner=?', owner)!;
  }
  records(owner: string, after: number, through = Number.MAX_SAFE_INTEGER, limit = 200): WorkRecord[] {
    return this.store.all<WorkRecord>(`SELECT r.sequence,r.kind,r.at,r.data,(SELECT sequence FROM work_records first WHERE first.owner=r.owner AND first.source=r.source ORDER BY sequence LIMIT 1) AS step_ref FROM work_records r WHERE r.owner=? AND r.sequence>? AND r.sequence<=? AND ${DISPLAY_RECORD_FILTER} ORDER BY r.sequence LIMIT ?`, owner, after, through, limit);
  }
  activity(owner: string, id: string): WorkActivity | undefined {
    const r = this.store.get<{ id: string; title: string; markdown: string; status: TaskStatus; refs: string; created_at: string; updated_at: string }>('SELECT * FROM work_activities WHERE owner=? AND id=?', owner, id);
    return r ? { id: r.id, title: r.title, markdown: r.markdown, status: this.currentStatus(owner, r.status, JSON.parse(r.refs).taskIds), ...JSON.parse(r.refs), createdAt: r.created_at, updatedAt: r.updated_at } : undefined;
  }
  summaries(owner: string) {
    return this.store.all<{ id: string; title: string; status: TaskStatus; taskIds: string; createdAt: string; updatedAt: string }>("SELECT id,title,status,json_extract(refs,'$.taskIds') AS taskIds,created_at AS createdAt,updated_at AS updatedAt FROM work_activities WHERE owner=? ORDER BY updated_at DESC,id LIMIT 100", owner).map(r => { const taskIds = JSON.parse(r.taskIds) as string[]; return { ...r, taskIds, status: this.currentStatus(owner, r.status, taskIds) }; });
  }
  directory(owner: string, offset = 0, limit = 50, query = '') {
    const pattern = `%${query}%`;
    const total = this.store.get<{ n: number }>('SELECT count(*) n FROM work_activities WHERE owner=? AND (title LIKE ? OR refs LIKE ?)', owner, pattern, pattern)!.n;
    const items = this.store.all<{ id: string; title: string; status: TaskStatus; taskIds: string }>("SELECT id,title,status,json_extract(refs,'$.taskIds') AS taskIds FROM work_activities WHERE owner=? AND (title LIKE ? OR refs LIKE ?) ORDER BY updated_at DESC,id LIMIT ? OFFSET ?", owner, pattern, pattern, limit, offset).map(({ taskIds, ...row }) => ({ ...row, status: this.currentStatus(owner, row.status, JSON.parse(taskIds)) }));
    return { total, items };
  }
  private currentStatus(owner: string, status: TaskStatus, taskIds: string[]): TaskStatus {
    const statuses = taskIds.map(id => this.store.get<{ status: TaskStatus }>('SELECT status FROM tasks WHERE owner=? AND id=?', owner, id)?.status);
    return (['running', 'stopping', 'waiting', 'queued'] as const).find(s => statuses.includes(s)) ?? status;
  }
  progress(owner: string, ids: number[]): WorkStep[] {
    const steps = new Map<string, WorkStep>();
    for (const id of ids) {
      const row = this.store.get<{ source: string; kind: string }>('SELECT source,kind FROM work_records WHERE owner=? AND sequence=?', owner, id);
      if (!row || row.kind !== 'step') throw new Error('步骤引用不存在');
      const latest = this.store.get<WorkRecord>('SELECT sequence,kind,at,data FROM work_records WHERE owner=? AND source=? ORDER BY sequence DESC LIMIT 1', owner, row.source)!;
      const first = this.store.get<{ sequence: number; at: string }>('SELECT sequence,at FROM work_records WHERE owner=? AND source=? ORDER BY sequence LIMIT 1', owner, row.source)!;
      const data = JSON.parse(latest.data);
      steps.set(row.source, { id: first.sequence, taskId: data.taskId, conversationId: data.conversationId, toolId: row.source.slice(`tool:${data.conversationId}:`.length), description: data.description, completed: ['done', 'error', 'cancelled'].includes(data.status), createdAt: first.at });
    }
    return [...steps.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }
  toolDetail(owner: string, activityId: string, stepId: number): WorkToolDetail | undefined {
    const activity = this.activity(owner, activityId);
    if (!activity) return;
    const step = this.progress(owner, activity.stepIds).find(item => item.id === stepId);
    if (!step) return;
    // Preserve the existing read-only work source without loading an entire debug trail.
    const row = this.store.get<{ detail: string }>("SELECT tool.value AS detail FROM debug d,json_each(d.data,'$.tools') tool WHERE d.owner=? AND d.conversation_id=? AND tool.type='object' AND json_extract(tool.value,'$.id')=? ORDER BY d.id DESC LIMIT 1", owner, step.conversationId, step.toolId);
    if (!row) return;
    const detail = JSON.parse(row.detail) as WorkToolDetail;
    if (typeof detail.name !== 'string') return;
    if (typeof detail.arguments === 'string') {
      try { detail.arguments = JSON.parse(detail.arguments); } catch { /* Preserve original arguments. */ }
    }
    return detail;
  }
  commit(owner: string, batchId: string, updates: ActivityInput[]) {
    const state = this.state(owner);
    if (state.batch_id !== batchId) throw new Error('观察批次已结束或助手已重置');
    const ids: string[] = [];
    for (const input of updates) {
      const prior = input.id ? this.activity(owner, input.id) : undefined;
      if (input.id && !prior) throw new Error('工作不存在');
      const tasks = input.taskIds.map(id => { const t = this.store.task(owner, id); if (!t) throw new Error('任务引用不存在'); return t; });
      for (const seq of input.messageSequences) if (!this.store.get('SELECT id FROM messages WHERE owner=? AND sequence=?', owner, seq)) throw new Error('消息引用不存在');
      this.progress(owner, input.stepIds);
      for (const fid of input.fileIds) if (!this.store.file(owner, fid)) throw new Error('文件引用不存在');
      const active = tasks.find(t => ['queued','running','waiting','stopping'].includes(t.status));
      const status = active?.status ?? input.status;
      const refs = JSON.stringify({ taskIds: input.taskIds, messageSequences: input.messageSequences, stepIds: input.stepIds, fileIds: input.fileIds });
      const id = prior?.id ?? randomUUID(), at = new Date().toISOString();
      this.store.run('INSERT INTO work_activities VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,markdown=excluded.markdown,status=excluded.status,refs=excluded.refs,updated_at=excluded.updated_at', id, owner, input.title, input.markdown, status, refs, prior?.createdAt ?? at, at);
      ids.push(id);
    }
    this.store.run('UPDATE display_state SET cursor=through,batch_id=NULL,command_id=NULL WHERE owner=?', owner);
    this.store.event(owner);
    return { activityIds: ids, observedThrough: state.through };
  }
}
