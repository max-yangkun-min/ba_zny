import type { ContextAttachment } from '@blade-hq/agent-client';
import type { Store, CommandRow } from './store.js';
import { contextSummary, textPrefix } from './context-summary.js';
import { formatInputTime, INPUT_TIME_CONTEXT_ID } from './input-time.js';

export const UI_EVENTS_CONTEXT_ID = 'pa:ui-events';
type Event = { sequence: number; summary: string | null; goal_event: number | null; mod_operation: number | null; created_at: string };
type Input = { contextAttachments?: ContextAttachment[]; uiEventsThrough?: number };

// One timeline: goal and Mod facts stay in their existing domain records.
// This index references them instead of maintaining a second copy of their facts.
export class UIEvents {
  constructor(private store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS ui_events(
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL REFERENCES users(id),
      summary TEXT,
      goal_event INTEGER UNIQUE REFERENCES goal_events(sequence), mod_operation INTEGER UNIQUE REFERENCES mod_operations(id),
      created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ui_events_owner ON ui_events(owner,sequence);`);
  }
  record(owner: string, summary: string | null, options: { goalEvent?: number; modOperation?: number } = {}) {
    if (!this.store.inTransaction) throw new Error('界面事件必须与业务写入在同一事务内');
    return Number(this.store.run('INSERT INTO ui_events(owner,summary,goal_event,mod_operation,created_at) VALUES(?,?,?,?,?)', owner, summary, options.goalEvent ?? null, options.modOperation ?? null, new Date().toISOString()).lastInsertRowid);
  }
  change<T>(owner: string, summary: string | ((result: T) => string), work: () => T): T {
    const run = () => { const result = work(); this.record(owner, typeof summary === 'function' ? summary(result) : summary); return result; };
    return this.store.inTransaction ? run() : this.store.transaction(run);
  }
  private describe(event: Event) {
    if (event.goal_event) {
      const fact = this.store.get<{goal_id: string; summary: string; before_snapshot: string | null; after_snapshot: string}>(
        'SELECT goal_id,summary,before_snapshot,after_snapshot FROM goal_events WHERE sequence=?', event.goal_event)!;
      const before = fact.before_snapshot ? JSON.parse(fact.before_snapshot) : null, after = JSON.parse(fact.after_snapshot);
      const statuses: Record<string, string> = { active: '进行中', completed: '已完成', paused: '已暂停', archived: '已归档' };
      // A status click did not change the old description. Repeating it as an
      // "after" snapshot would present an ended plan as current work again.
      const changes = Object.fromEntries(['title', 'description', 'deadline'].filter(key => before?.[key] !== after[key])
        .map(key => [key, { before: before?.[key] ?? null, after: after[key] }]));
      return `用户在目标页修改「${after.title}」（${fact.goal_id}）：${fact.summary}；${before ? `原状态：${statuses[before.status]}；` : ''}现状态：${statuses[after.status]}${Object.keys(changes).length ? `；内容修改：${JSON.stringify(changes)}` : ''}`;
    }
    if (event.mod_operation) {
      const { body } = this.store.get<{body: string}>('SELECT body FROM mod_operations WHERE id=?', event.mod_operation)!;
      const op = JSON.parse(body);
      return `用户在工作界面「${op.modName}」的「${op.panelTitle}」执行「${op.action}」（Mod ${op.binding.modId}，面板 ${op.binding.instanceId}，数据 ${op.dataset}，范围 ${op.namespace}）：${JSON.stringify(op.changes ?? { approved: op.approved })}`;
    }
    return event.summary!;
  }
  read(owner: string, input: { id?: string; before?: number; offset: number; limit: number }) {
    const events = this.store.all<Event>(`SELECT * FROM ui_events WHERE owner=?
      AND (? IS NULL OR sequence=?) AND (? IS NULL OR sequence<?)
      ORDER BY sequence DESC LIMIT ? OFFSET ?`, owner, input.id ?? null, input.id ?? null,
      input.before ?? null, input.before ?? null, input.limit, input.id ? 0 : input.offset);
    if (input.id) {
      const event = events[0];
      if (!event) return { event: null, nextOffset: null };
      // MCP text is limited to 20 KB. Page a single large fact as text rather
      // than returning a record whose last fields the model can never reach.
      const characters = [...this.describe(event)];
      const description = textPrefix(characters.slice(input.offset).join(''), 8 * 1024);
      const next = input.offset + [...description].length;
      return { event: { sequence: event.sequence, createdAt: event.created_at, description },
        textLength: characters.length, offset: input.offset, nextOffset: next < characters.length ? next : null };
    }
    const summaryBytes = Math.min(512, Math.floor(6000 / Math.max(1, events.length)));
    return { events: events.map(event => ({ sequence: event.sequence, createdAt: event.created_at,
      description: contextSummary(this.describe(event), `完整记录：id="${event.sequence}"。`, summaryBytes) })),
      nextCursor: events.length === input.limit ? events.at(-1)!.sequence : null };
  }
  // The original command owns the cursor and batch. Freezing it with prepared input
  // makes delivery retries/restarts reuse the same facts; later inputs omit old facts.
  // ContextProjector compares snapshots, but cannot acknowledge an append-only feed.
  attach(command: CommandRow, payload: Input) {
    if (payload.uiEventsThrough !== undefined) return;
    const through = this.store.get<{n: number}>(`SELECT COALESCE(MAX(json_extract(payload,'$.uiEventsThrough')),0) n FROM commands
      WHERE owner=? AND conversation_id=? AND id<>? AND status<>'failed'`, command.owner, command.conversation_id, command.id)!.n;
    const events = this.store.all<Event>('SELECT * FROM ui_events WHERE owner=? AND sequence>? ORDER BY sequence', command.owner, through);
    payload.uiEventsThrough = events.at(-1)?.sequence ?? through;
    payload.contextAttachments = (payload.contextAttachments ?? []).filter(item => item.id !== UI_EVENTS_CONTEXT_ID);
    if (!events.length) return;
    const zone = payload.contextAttachments.find(item => item.id === INPUT_TIME_CONTEXT_ID)?.data?.timeZone;
    const timeZone = typeof zone === 'string' ? zone : 'UTC';
    payload.contextAttachments.push({ id: UI_EVENTS_CONTEXT_ID, label: '上次以来发生的事', update_format: 'snapshot',
      content: contextSummary(['## 上次以来发生的事', ...events.map(event => `- ${formatInputTime(event.created_at, timeZone).localTime} [事件 ${event.sequence}，操作人：用户，来源：界面] ${this.describe(event)}`)].join('\n'),
        `本批共 ${events.length} 条界面操作，事件编号 ${events[0].sequence} 至 ${events.at(-1)!.sequence}。完整记录用 query_work_records(kind="ui-events", before=${events.at(-1)!.sequence + 1}, limit=20) 向前分页读取；单条详情用 kind="ui-events" 和 id="事件编号" 查询，offset 按字符偏移，nextOffset 继续读取。`) });
  }
}
