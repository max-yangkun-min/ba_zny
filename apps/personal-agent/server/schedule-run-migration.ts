import type { Store } from './store.js';

// Upgrade only the preceding PA ledger. Old tool receipts have a command-scoped
// key and a frozen task generation; result receipts reference their producer.
// Shared activities and row order are deliberately not evidence of ownership.
export function backfillScheduleRuns(store: Store) {
  return store.run(`WITH RECURSIVE
    roots(owner,command_id,run_id) AS (
      SELECT r.owner,a.command_id,r.id FROM schedule_runs r JOIN activity_runs a ON a.owner=r.owner AND a.command_id=r.command_id
      UNION
      SELECT a.owner,a.command_id,r.id FROM activity_runs a JOIN commands c ON c.id=a.command_id AND c.owner=a.owner
        JOIN json_each(c.payload,'$.contextAttachments') j JOIN schedule_runs r ON r.owner=a.owner
        AND r.id=json_extract(j.value,'$.data.runId') AND r.schedule_id=json_extract(j.value,'$.data.scheduleId')
        WHERE json_extract(j.value,'$.id')='schedule:'||r.id
    ), reached(owner,command_id,run_id) AS (
      SELECT owner,command_id,run_id FROM roots
      UNION
      SELECT p.owner,c.id,p.run_id FROM reached p JOIN commands c ON c.owner=p.owner
        WHERE json_extract(c.payload,'$.resumedFrom')=p.command_id OR json_extract(c.payload,'$.questionCommandId')=p.command_id
      UNION
      SELECT p.owner,child.command_id,p.run_id FROM reached p
        JOIN activity_runs parent ON parent.command_id=p.command_id AND parent.owner=p.owner
        JOIN tool_receipts receipt ON receipt.conversation_id=parent.conversation_id
          AND receipt.request_id>=p.command_id||':' AND receipt.request_id<p.command_id||';'
          AND receipt.name IN ('delegate_task','append_task')
        JOIN conversations worker ON worker.owner=p.owner AND worker.task_id=json_extract(receipt.result,'$.task.id')
        JOIN activity_runs child ON child.conversation_id=worker.id AND child.owner=p.owner
        JOIN commands c ON c.id=child.command_id AND c.owner=p.owner AND c.kind='instruction'
          AND json_extract(c.payload,'$.taskGeneration')=json_extract(receipt.result,'$.task.generation')
        WHERE json_type(receipt.result,'$.task.generation')='integer'
      UNION
      SELECT p.owner,c.id,p.run_id FROM reached p JOIN commands c ON c.owner=p.owner AND c.kind='result'
        JOIN json_each(c.payload,'$.contextAttachments') j
        WHERE json_extract(j.value,'$.id')=p.command_id AND json_extract(j.value,'$.data.commandId')=p.command_id
    ), certain AS (
      SELECT owner,command_id,MIN(run_id) run_id FROM reached GROUP BY owner,command_id HAVING COUNT(DISTINCT run_id)=1
    )
    UPDATE activity_runs AS a SET schedule_run_id=(SELECT run_id FROM certain s WHERE s.owner=a.owner AND s.command_id=a.command_id)
      WHERE a.schedule_run_id IS NULL AND EXISTS(SELECT 1 FROM certain s WHERE s.owner=a.owner AND s.command_id=a.command_id)`);
}
