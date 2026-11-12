import { CronExpressionParser } from 'cron-parser';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import { resolveInputTime } from './input-time.js';

// The retired table is the migration marker. All changes, including its removal,
// commit together; live commands, task generations and run identities stay intact.
export function migrateSchedules(store: Store, now = new Date()) {
  const columns = (table: string) => store.all<{name: string}>(`PRAGMA table_info(${table})`);
  store.transaction(() => {
    if (!columns('schedules').some(c => c.name === 'audience')) {
      store.db.exec(`ALTER TABLE schedules ADD COLUMN audience TEXT NOT NULL DEFAULT 'user';
        ALTER TABLE schedules ADD COLUMN progress TEXT;
        ALTER TABLE schedules ADD COLUMN adjusted_at TEXT;
        UPDATE schedules SET audience='internal' WHERE json_extract(workRefs,'$.fallback')=1
          OR (cron='' AND dueAt IS NULL) OR json_extract(workRefs,'$.taskId') IS NOT NULL
          OR json_extract(workRefs,'$.activityId') IS NOT NULL
          OR recipientConversationId IN (SELECT id FROM conversations WHERE role='worker');
        UPDATE schedules SET audience='internal' WHERE (owner,id) IN (SELECT c.owner,json_extract(r.result,'$.schedule.id') FROM tool_receipts r JOIN conversations c ON c.id=r.conversation_id WHERE r.name='schedule_wait');
        UPDATE schedules SET audience='user' WHERE (owner,id) IN (SELECT c.owner,json_extract(r.result,'$.schedule.id') FROM tool_receipts r JOIN conversations c ON c.id=r.conversation_id WHERE r.name='schedule_create');`);
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS schedule_messages(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,schedule_id TEXT NOT NULL REFERENCES schedules(id),title TEXT NOT NULL,run_ids TEXT NOT NULL);`);
    if (!columns('goals').length) return;
    const stamp = now.toISOString(), expires = new Date(+now + 7 * 86400000).toISOString();
    for (const goal of store.all<{id: string; owner: string; title: string; description: string; deadline: string | null; status: string; continuation?: string}>("SELECT * FROM goals WHERE status IN ('active','paused')")) {
      const latest = store.get<{payload: string}>("SELECT payload FROM commands WHERE owner=? AND kind IN ('user','answer') ORDER BY rowid DESC LIMIT 1", goal.owner);
      const timezone = resolveInputTime(latest ? JSON.parse(latest.payload) : {}, undefined, 'Asia/Shanghai').timeZone;
      const next = CronExpressionParser.parse('0 9 * * *', { currentDate: now, tz: timezone }).next().toISOString();
      const continuation = goal.continuation ? JSON.parse(goal.continuation) : null;
      const progress = continuation ? JSON.stringify({ conclusion: continuation.conclusion ?? '', nextStep: continuation.nextStep ?? '', checkedAt: continuation.checkedAt ?? stamp }) : null;
      const recipient = store.main(goal.owner).id;
      store.run(`INSERT INTO schedules(id,owner,title,description,script,instruction,workdir,cron,timezone,enabled,expires_at,next_at,created_at,updated_at,recipientConversationId,workRefs,audience,progress)
        VALUES(?,?,?,?,'',?,'/root','0 9 * * *',?,?,?,?,?,?,?,'{}','user',?)`,
        randomUUID(), goal.owner, goal.title, goal.description,
        [`工作：${goal.title}`, goal.description, goal.deadline ? `截止日期：${goal.deadline}` : '', '结合上次进展持续推进，在有进展或需要用户决定时告知用户。执行结束前用 schedule_check 保存结论和下一步。'].filter(Boolean).join('\n'),
        timezone, goal.status === 'active' ? 1 : 0, expires, goal.status === 'active' ? next : null, stamp, stamp, recipient, progress);
    }
    // A checking fallback can still return its original result. Disable future
    // triggers, retain any run's schedule FK, and remove empty fallback entries.
    store.db.exec(`UPDATE schedules SET enabled=0,next_at=NULL,deleted=1,audience='internal' WHERE json_extract(workRefs,'$.fallback')=1;
      DELETE FROM schedules WHERE json_extract(workRefs,'$.fallback')=1 AND NOT EXISTS(SELECT 1 FROM schedule_runs r WHERE r.schedule_id=schedules.id);
      UPDATE schedules SET workRefs=json_remove(workRefs,'$.goalId','$.actionId','$.fallback');
      UPDATE schedule_runs SET snapshot=json_remove(snapshot,'$.workRefs.goalId','$.workRefs.actionId','$.workRefs.fallback');
      UPDATE event_subscriptions SET value=json_remove(value,'$.workRefs.goalId','$.workRefs.actionId');`);
    if (columns('ui_events').some(c => c.name === 'goal_event')) {
      const through = store.get<{seq: number}>("SELECT seq FROM sqlite_sequence WHERE name='ui_events'")?.seq ?? 0;
      store.db.exec(`CREATE TABLE ui_events_without_goals(sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL REFERENCES users(id),summary TEXT,mod_operation INTEGER UNIQUE REFERENCES mod_operations(id),created_at TEXT NOT NULL);
        INSERT INTO ui_events_without_goals SELECT sequence,owner,summary,mod_operation,created_at FROM ui_events WHERE goal_event IS NULL;
        DROP TABLE ui_events; ALTER TABLE ui_events_without_goals RENAME TO ui_events;
        CREATE INDEX ui_events_owner ON ui_events(owner,sequence);`);
      // Frozen environment batches use this cursor, even for removed facts.
      store.run("INSERT INTO sqlite_sequence(name,seq) SELECT 'ui_events',? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='ui_events')", through);
      store.run("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='ui_events'", through);
    }
    // Drop referencing columns before the referenced tables (foreign_keys=ON).
    if (columns('tasks').some(c => c.name === 'goal_id')) store.db.exec('ALTER TABLE tasks DROP COLUMN goal_id');
    store.db.exec(`DELETE FROM goal_action_tasks; DELETE FROM goal_actions; DELETE FROM goal_events;
      DROP TABLE goal_action_tasks; DROP TABLE goal_actions; DROP TABLE goals; DROP TABLE goal_events;`);
  });
}
