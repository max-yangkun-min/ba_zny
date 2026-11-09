import { randomUUID } from 'node:crypto';
import type { Blueprint, Stage } from '../shared/blueprint.js';
import type { BlueprintRepo } from './blueprints.js';
import type { Store } from './store.js';

export interface RuntimePending {
  kind: 'self' | 'external' | 'agent';
  actor: string;
  role?: string;
  ruleId?: string;
  chainId?: string;
  nodeId?: string;
  need?: 'contacted' | 'approved';
}

export interface RuntimeArtifact {
  id: string;
  name: string;
  mime: string;
  content: string;
  createdAt: string;
}

export interface RuntimeAttentionQuestion {
  question: string;
  options: { label: string; description: string }[];
  multiSelect?: boolean;
}

export interface RuntimeAttention {
  id: string;
  question: string;
  toolCallId: string | null;
  questions: RuntimeAttentionQuestion[];
  createdAt: string;
}

export interface RuntimeEvent {
  id: string;
  type: string;
  text: string;
  createdAt: string;
}

export interface RuntimeItem {
  id: string;
  title: string;
  source: string;
  content: string;
  agentSessionId: string | null;
  sessionUrl: string | null;
  agentStatus: string | null;
  status: 'active' | 'completed';
  completedAt: string | null;
  attention: RuntimeAttention | null;
  issueKey: string;
  itemType: string;
  assigneeId: string | null;
  reporterId: string;
  priority: string | null;
  dueAt: string | null;
  labels: string[];
  stageId: string;
  stageName: string;
  /** 当前阶段是否没有下一节点（按 exitTo 优先规则判断），确认/完成它会直接结单。 */
  isLastStage: boolean;
  pending: RuntimePending;
  createdAt: string;
  updatedAt: string;
  events: RuntimeEvent[];
}

interface ItemRow {
  id: string;
  title: string;
  source: string;
  stage_id: string;
  completed_at: string | null;
  issue_key: string | null;
  item_type: string;
  assignee_id: string | null;
  priority: string | null;
  due_at: string | null;
  labels: string;
  payload: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** 本人确认后唤醒助手用的提示：已结单时告诉它结束，不要再说“进入下一步”。 */
export function approvalNotice(item: RuntimeItem): string {
  if (item.status === 'completed') return '本人已确认最后一步，事项已结单完成。请不要再推进或补充执行，只需按需向用户简述结果。';
  return '本人已确认当前步骤，已进入下一步。请调用 workbench_task_read 查看状态并按需继续。';
}

interface EventRow { id: string; type: string; text: string; created_at: string }

/** 工作台运行态：事项按阶段推进，当前阶段决定卡在谁手里。 */
export class RuntimeService {
  constructor(private readonly store: Store, private readonly blueprints: BlueprintRepo, private readonly baUrl = '') {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS work_items(
        id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        stage_id TEXT NOT NULL,
        completed_at TEXT,
        issue_key TEXT,
        item_type TEXT NOT NULL DEFAULT '事项',
        assignee_id TEXT,
        priority TEXT,
        due_at TEXT,
        labels TEXT NOT NULL DEFAULT '[]',
        payload TEXT NOT NULL DEFAULT '{}',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_item_events(
        id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS work_items_workbench ON work_items(workbench_id, stage_id);
      CREATE TABLE IF NOT EXISTS work_item_attention(
        item_id TEXT PRIMARY KEY,
        workbench_id TEXT NOT NULL,
        question TEXT NOT NULL,
        tool_call_id TEXT,
        questions TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_item_confirmations(
        workbench_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        point_id TEXT NOT NULL,
        confirmed_at TEXT NOT NULL,
        PRIMARY KEY(item_id, point_id));
    `);
    const columns = this.store.db.prepare('PRAGMA table_info(work_items)').all() as unknown as { name: string }[];
    if (!columns.some(column => column.name === 'completed_at')) this.store.db.exec('ALTER TABLE work_items ADD COLUMN completed_at TEXT');
    if (!columns.some(column => column.name === 'issue_key')) this.store.db.exec('ALTER TABLE work_items ADD COLUMN issue_key TEXT');
    if (!columns.some(column => column.name === 'item_type')) this.store.db.exec("ALTER TABLE work_items ADD COLUMN item_type TEXT NOT NULL DEFAULT '事项'");
    if (!columns.some(column => column.name === 'assignee_id')) this.store.db.exec('ALTER TABLE work_items ADD COLUMN assignee_id TEXT');
    if (!columns.some(column => column.name === 'priority')) this.store.db.exec('ALTER TABLE work_items ADD COLUMN priority TEXT');
    if (!columns.some(column => column.name === 'due_at')) this.store.db.exec('ALTER TABLE work_items ADD COLUMN due_at TEXT');
    if (!columns.some(column => column.name === 'labels')) this.store.db.exec("ALTER TABLE work_items ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'");
    // 旧事项补一个工作台内唯一的轻量 issue key。
    for (const row of this.store.all<{ id: string; workbench_id: string }>('SELECT id,workbench_id FROM work_items WHERE issue_key IS NULL ORDER BY created_at')) {
      this.store.run('UPDATE work_items SET issue_key=? WHERE id=?', this.nextIssueKey(row.workbench_id), row.id);
    }
    this.store.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS work_items_issue_key ON work_items(workbench_id, issue_key)');
    this.backfillAssignees();

    const attentionColumns = this.store.db.prepare('PRAGMA table_info(work_item_attention)').all() as unknown as { name: string }[];
    if (!attentionColumns.some(column => column.name === 'tool_call_id')) this.store.db.exec('ALTER TABLE work_item_attention ADD COLUMN tool_call_id TEXT');
    if (!attentionColumns.some(column => column.name === 'questions')) this.store.db.exec("ALTER TABLE work_item_attention ADD COLUMN questions TEXT NOT NULL DEFAULT '[]'");
  }

  get(workbenchId: string, itemId: string): RuntimeItem | null {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) return null;
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    return row ? this.view(blueprint, row) : null;
  }

  addEvent(workbenchId: string, itemId: string, type: string, text: string) {
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, type, text, new Date().toISOString());
  }

  artifacts(workbenchId: string, itemId: string): RuntimeArtifact[] {
    try {
      return this.store.all<{ id: string; name: string; mime: string; content: string; created_at: string }>(
        'SELECT id,name,mime,content,created_at FROM work_item_artifacts WHERE workbench_id=? AND item_id=? ORDER BY created_at DESC',
        workbenchId, itemId,
      ).map(row => ({ id: row.id, name: row.name, mime: row.mime, content: row.content, createdAt: row.created_at }));
    } catch { return []; }
  }

  list(workbenchId: string): { items: RuntimeItem[] } {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const rows = this.store.all<ItemRow>('SELECT * FROM work_items WHERE workbench_id=? ORDER BY updated_at DESC', workbenchId);
    return { items: rows.map(row => this.view(blueprint, row)) };
  }

  /** 所有工作台当前在运行的事项，供工坊的运行看板使用。 */
  running(): (RuntimeItem & { workbenchId: string; workbenchName: string; workbenchPosition: string })[] {
    const rows = this.store.all<{ workbench_id: string }>('SELECT DISTINCT workbench_id FROM work_items WHERE completed_at IS NULL');
    const result: (RuntimeItem & { workbenchId: string; workbenchName: string; workbenchPosition: string })[] = [];
    for (const row of rows) {
      const blueprint = this.blueprints.get(row.workbench_id);
      if (!blueprint) continue;
      for (const item of this.list(row.workbench_id).items) {
        if (item.status === 'completed') continue;
        result.push({ ...item, workbenchId: row.workbench_id, workbenchName: blueprint.name, workbenchPosition: blueprint.position });
      }
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  seed(workbenchId: string, actor: string): RuntimeItem[] {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const existing = this.store.get<{ n: number }>('SELECT count(*) AS n FROM work_items WHERE workbench_id=?', workbenchId)?.n ?? 0;
    if (existing) return this.list(workbenchId).items;
    const stages = [...blueprint.flow.stages].sort((a, b) => a.order - b.order);
    if (!stages.length) throw new Error('流程还没有阶段');
    const typeName = blueprint.capability.itemTypes[0]?.name ?? '事项';
    const now = new Date().toISOString();
    const create = this.store.db.prepare(`INSERT INTO work_items(id,workbench_id,title,source,stage_id,issue_key,item_type,assignee_id,priority,due_at,labels,payload,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const event = this.store.db.prepare('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)');
    this.store.transaction(() => {
      for (let index = 0; index < Math.min(4, stages.length + 1); index += 1) {
        const id = `item-${randomUUID()}`;
        const stage = stages[Math.min(index, stages.length - 1)]!;
        const title = `${typeName} · ${stage.name} ${index + 1}`;
        create.run(id, workbenchId, title, '示例数据', stage.id, this.nextIssueKey(workbenchId), typeName, actor, null, null, '[]', JSON.stringify({}), actor, now, now);
        event.run(`evt-${randomUUID()}`, workbenchId, id, 'created', '事项进入流程', now);
      }
    });
    return this.list(workbenchId).items;
  }

  createFromStart(workbenchId: string, actor: string, payload: unknown, title?: string, source = '外部 Webhook', eventText = '由任务源 Webhook 发起', assigneeId?: string | null): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const stage = blueprint.flow.stages.find(item => item.id === blueprint.flow.triggerStageId)
      ?? [...blueprint.flow.stages].sort((a, b) => a.order - b.order)[0];
    if (!stage) throw new Error('流程还没有阶段');
    const id = `item-${randomUUID()}`;
    const now = new Date().toISOString();
    const itemType = blueprint.capability.itemTypes[0]?.name ?? '事项';
    this.store.run(`INSERT INTO work_items(id,workbench_id,title,source,stage_id,issue_key,item_type,assignee_id,priority,due_at,labels,payload,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, workbenchId, title ?? `${itemType} · 外部数据`, source, stage.id, this.nextIssueKey(workbenchId), itemType, this.resolveAssignee(workbenchId, actor, assigneeId), null, null, '[]', JSON.stringify(payload ?? {}), actor, now, now);
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, id, 'created', eventText, now);
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', id)!);
  }

  /** BA 发起 AskUserQuestion 时，强制生成一个待本人确认点。 */
  requireAttention(workbenchId: string, itemId: string, question: string, toolCallId: string | null = null, questions: unknown[] = []): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    const now = new Date().toISOString();
    this.store.run('INSERT INTO work_item_attention(item_id,workbench_id,question,tool_call_id,questions,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET question=excluded.question, tool_call_id=excluded.tool_call_id, questions=excluded.questions, created_at=excluded.created_at', itemId, workbenchId, question.slice(0, 8000), toolCallId, JSON.stringify(questions), now);
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'needs_attention', '助手发起提问，等待本人确认', now);
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  clearAttention(itemId: string) {
    this.store.run('DELETE FROM work_item_attention WHERE item_id=?', itemId);
  }

  updateItem(workbenchId: string, itemId: string, actor: string, input: { itemType?: string; assigneeId?: string | null; priority?: string | null; dueAt?: string | null; labels?: string[] }): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    const updates: string[] = [];
    const values: (string | null)[] = [];
    if (input.itemType !== undefined) { updates.push('item_type=?'); values.push(input.itemType); }
    if (input.assigneeId !== undefined) { updates.push('assignee_id=?'); values.push(input.assigneeId); }
    if (input.priority !== undefined) { updates.push('priority=?'); values.push(input.priority); }
    if (input.dueAt !== undefined) { updates.push('due_at=?'); values.push(input.dueAt); }
    if (input.labels !== undefined) { updates.push('labels=?'); values.push(JSON.stringify(input.labels)); }
    if (!updates.length) return this.view(blueprint, row);
    updates.push('updated_at=?');
    values.push(new Date().toISOString());
    this.store.run(`UPDATE work_items SET ${updates.join(',')} WHERE id=?`, ...values, itemId);
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'updated', `${actor} 更新了事项字段`, new Date().toISOString());
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  /** 完成事项：当前步骤不能有未完成的本人/外部确认。 */
  complete(workbenchId: string, itemId: string, actor: string): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    if (row.completed_at) return this.view(blueprint, row);
    if (this.store.get('SELECT 1 AS ok FROM work_item_attention WHERE item_id=?', itemId)) throw new Error('助手正在等待本人回答，不能标记完成');
    const item = this.view(blueprint, row);
    if (item.pending.kind !== 'agent') throw new Error(item.pending.kind === 'self' ? '当前步骤还有本人确认，不能标记完成' : `当前步骤还在等 ${item.pending.actor} 确认，不能标记完成`);
    const now = new Date().toISOString();
    this.store.run('UPDATE work_items SET completed_at=?, updated_at=? WHERE id=?', now, now, itemId);
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'completed', `${actor} 标记完成`, now);
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  /** 只允许推进「助手在办」的步骤；人审和外部卡点必须先走确认。 */
  advance(workbenchId: string, itemId: string, actor: string, source = 'api'): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    if (row.completed_at) throw new Error('事项已完成，不能再推进');
    if (this.store.get('SELECT 1 AS ok FROM work_item_attention WHERE item_id=?', itemId)) throw new Error('助手正在等待本人回答，不能推进');
    const stage = blueprint.flow.stages.find(item => item.id === row.stage_id);
    if (!stage) throw new Error('当前阶段不存在');
    if (stage.human) throw new Error('当前步骤轮到你本人确认，不能由接口推进；请先完成确认');
    if (stage.counterparty) {
      const point = (blueprint.flow.confirmations ?? []).find(item => item.stageId === stage.id && item.kind === 'external');
      if (!point || !this.isItemConfirmed(itemId, point.id)) throw new Error(`当前步骤在等 ${stage.counterparty.chainId}/${stage.counterparty.nodeId} 的他人确认，不能由接口推进`);
    }
    const next = this.nextStage(blueprint, stage);
    if (!next) throw new Error('当前事项已经在最后一步，没有下一节点');
    const now = new Date().toISOString();
    this.store.run('UPDATE work_items SET stage_id=?, updated_at=? WHERE id=?', next.id, now, itemId);
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'advanced', `${source}（${actor}）推进：${stage.name} → ${next.name}`, now);
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  createManual(workbenchId: string, actor: string, title: string, content: string, assigneeId?: string): RuntimeItem {
    if (assigneeId && !this.blueprints.isMember(workbenchId, assigneeId)) throw new Error('负责人必须是工作台成员');
    return this.createFromStart(workbenchId, actor, { title, content }, title, '手工创建', '手工创建事项', assigneeId);
  }

  /** 外部确认 Webhook 验证通过后推进；只接受该阶段对应的确认点。 */
  private isItemConfirmed(itemId: string, pointId: string): boolean {
    return Boolean(this.store.get('SELECT 1 AS ok FROM work_item_confirmations WHERE item_id=? AND point_id=?', itemId, pointId));
  }

  confirmExternal(workbenchId: string, itemId: string, pointId: string, actor = 'webhook'): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    if (row.completed_at) throw new Error('事项已完成');
    if (this.store.get('SELECT 1 AS ok FROM work_item_attention WHERE item_id=?', itemId)) throw new Error('助手正在等待本人回答');
    const stage = blueprint.flow.stages.find(item => item.id === row.stage_id);
    if (!stage?.counterparty) throw new Error('当前步骤不是外部确认');
    const point = (blueprint.flow.confirmations ?? []).find(item => item.id === pointId);
    if (!point || point.stageId !== stage.id) throw new Error('确认点与当前步骤不匹配');
    const now = new Date().toISOString();
    this.store.run('INSERT OR IGNORE INTO work_item_confirmations(workbench_id,item_id,point_id,confirmed_at) VALUES(?,?,?,?)', workbenchId, itemId, pointId, now);
    const next = this.nextStage(blueprint, stage);
    if (next) {
      this.store.run('UPDATE work_items SET stage_id=?, updated_at=? WHERE id=?', next.id, now, itemId);
      this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'external_confirmed', `${actor} 外部确认：${point.label} → ${next.name}`, now);
    } else {
      this.store.run('UPDATE work_items SET updated_at=? WHERE id=?', now, itemId);
      this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'external_confirmed', `${actor} 外部确认：${point.label}（最后阶段，确认已落库）`, now);
    }
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  approve(workbenchId: string, itemId: string, actor: string): RuntimeItem {
    const blueprint = this.blueprints.get(workbenchId);
    if (!blueprint) throw new Error('工作台不存在');
    const row = this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=? AND workbench_id=?', itemId, workbenchId);
    if (!row) throw new Error('事项不存在');
    if (row.completed_at) throw new Error('事项已完成');
    if (this.store.get('SELECT 1 AS ok FROM work_item_attention WHERE item_id=?', itemId)) throw new Error('助手正在等待本人回答');
    const stage = blueprint.flow.stages.find(item => item.id === row.stage_id);
    if (!stage?.human) throw new Error('当前步骤不是自己确认');
    const next = this.nextStage(blueprint, stage);
    const now = new Date().toISOString();
    this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'confirmed', `${actor} 确认：${stage.human.gate}`, now);
    // 最后一步的本人确认本身就是完成动作：没有下一节点时直接结单，否则事项会永远停在这个确认点。
    if (!next) {
      this.store.run('UPDATE work_items SET completed_at=?, updated_at=? WHERE id=?', now, now, itemId);
      this.store.run('INSERT INTO work_item_events(id,workbench_id,item_id,type,text,created_at) VALUES(?,?,?,?,?,?)', `evt-${randomUUID()}`, workbenchId, itemId, 'completed', `${actor} 标记完成`, now);
      return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
    }
    this.store.run('UPDATE work_items SET stage_id=?, updated_at=? WHERE id=?', next.id, now, itemId);
    return this.view(blueprint, this.store.get<ItemRow>('SELECT * FROM work_items WHERE id=?', itemId)!);
  }

  /** 显式负责人必须属于工作台；外部任务未指定时随机分给一名工作台成员。 */
  private resolveAssignee(workbenchId: string, actor: string, assigneeId?: string | null): string | null {
    if (assigneeId !== undefined && assigneeId !== null) {
      if (!this.blueprints.isMember(workbenchId, assigneeId)) throw new Error('负责人必须是工作台成员');
      return assigneeId;
    }
    if (actor !== 'webhook') return actor;
    return this.randomAssignee(workbenchId);
  }

  private randomAssignee(workbenchId: string): string | null {
    const rows = this.store.all<{ member_id: string }>('SELECT member_id FROM workbench_members WHERE workbench_id=?', workbenchId);
    return rows.length ? rows[Math.floor(Math.random() * rows.length)]!.member_id : null;
  }

  /** 新事项默认承接人：手工创建归创建人，外部任务归工作台负责人。 */
  private defaultAssignee(workbenchId: string): string | null {
    const row = this.store.get<{ member_id: string }>("SELECT member_id FROM workbench_members WHERE workbench_id=? ORDER BY CASE WHEN role='负责人' THEN 0 ELSE 1 END, added_at LIMIT 1", workbenchId);
    return row?.member_id ?? null;
  }

  /** 旧事项没有负责人时补默认承接人，避免历史数据全部显示未分配。 */
  private backfillAssignees(): void {
    const rows = this.store.all<{ id: string; workbench_id: string; created_by: string }>('SELECT id,workbench_id,created_by FROM work_items WHERE assignee_id IS NULL');
    for (const row of rows) {
      const assignee = row.created_by && row.created_by !== 'webhook' ? row.created_by : this.defaultAssignee(row.workbench_id);
      if (assignee) this.store.run('UPDATE work_items SET assignee_id=? WHERE id=?', assignee, row.id);
    }
  }

  private nextIssueKey(workbenchId: string): string {
    const row = this.store.get<{ n: number }>("SELECT COALESCE(MAX(CAST(substr(issue_key, 4) AS INTEGER)), 0) AS n FROM work_items WHERE workbench_id=? AND issue_key LIKE 'OA-%'", workbenchId);
    return `OA-${(row?.n ?? 0) + 1}`;
  }

  private nextStage(blueprint: Blueprint, stage: Stage): Stage | undefined {
    if (stage.exitTo) return blueprint.flow.stages.find(item => item.id === stage.exitTo);
    return [...blueprint.flow.stages].sort((a, b) => a.order - b.order).find(item => item.order > stage.order);
  }

  private view(blueprint: Blueprint, row: ItemRow): RuntimeItem {
    const stage = blueprint.flow.stages.find(item => item.id === row.stage_id);
    const chain = stage?.counterparty ? blueprint.flow.chains.find(item => item.id === stage.counterparty!.chainId) : undefined;
    const node = chain?.nodes.find(item => item.id === stage?.counterparty?.nodeId);
    const externalPoint = stage?.counterparty
      ? (blueprint.flow.confirmations ?? []).find(item => item.stageId === stage.id && item.kind === 'external')
      : undefined;
    const externalConfirmed = externalPoint ? this.isItemConfirmed(row.id, externalPoint.id) : false;
    const attention = this.store.get<{ question: string; tool_call_id: string | null; questions: string; created_at: string }>('SELECT question,tool_call_id,questions,created_at FROM work_item_attention WHERE item_id=?', row.id);
    const pending: RuntimePending = attention ? { kind: 'self', actor: '我（工作台用户）', role: '待你确认' } : stage?.human
      ? { kind: 'self', actor: '我（工作台用户）', role: '工作台用户', ruleId: stage.human.gate }
      : stage?.counterparty && !externalConfirmed
        ? { kind: 'external', actor: node?.actor ?? '外部确认方', role: node?.role, chainId: stage.counterparty.chainId, nodeId: stage.counterparty.nodeId, need: stage.counterparty.need }
        : { kind: 'agent', actor: '助手' };
    const events = this.store.all<EventRow>('SELECT id,type,text,created_at FROM work_item_events WHERE workbench_id=? AND item_id=? ORDER BY created_at', blueprint.id, row.id)
      .map(event => ({ id: event.id, type: event.type, text: event.text, createdAt: event.created_at }));
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { payload = {}; }
    const content = typeof payload.content === 'string' ? payload.content : typeof payload.description === 'string' ? payload.description : '';
    let agent: { ba_session_id: string | null; status: string } | undefined;
    try { agent = this.store.get<{ ba_session_id: string | null; status: string }>('SELECT ba_session_id,status FROM workbench_task_agents WHERE item_id=?', row.id); } catch { agent = undefined; }
    const agentSessionId = agent?.ba_session_id ?? null;
    let labels: string[] = [];
    try { labels = JSON.parse(row.labels) as string[]; } catch { labels = []; }
    return {
      id: row.id,
      title: row.title,
      source: row.source,
      content,
      agentSessionId,
      sessionUrl: agentSessionId && this.baUrl ? `${this.baUrl.replace(/\/$/, '')}/chat/${encodeURIComponent(agentSessionId)}` : null,
      agentStatus: agent?.status ?? null,
      status: row.completed_at ? 'completed' : 'active',
      completedAt: row.completed_at,
      attention: attention ? { id: row.id, question: attention.question, toolCallId: attention.tool_call_id, questions: JSON.parse(attention.questions) as RuntimeAttentionQuestion[], createdAt: attention.created_at } : null,
      issueKey: row.issue_key ?? '',
      itemType: row.item_type,
      assigneeId: row.assignee_id,
      reporterId: row.created_by,
      priority: row.priority,
      dueAt: row.due_at,
      labels: Array.isArray(labels) ? labels : [],
      stageId: row.stage_id,
      stageName: stage?.name ?? '未知阶段',
      isLastStage: Boolean(stage) && !this.nextStage(blueprint, stage!),
      pending,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      events,
    };
  }
}
