import type { ContextAttachment } from '@blade-hq/agent-client';
import type { Store, CommandRow } from './store.js';

// Only unprepared inputs can be combined; a frozen request keeps its delivery identity.
export function mergeBackgroundInputs(store: Store, conversationId: string) {
  store.transaction(() => {
    const rows = store.all<CommandRow & { activity_id: string; fresh: number }>(`SELECT c.*,r.activity_id,
      CASE WHEN c.kind='instruction' AND a.source='background' AND
        (SELECT COUNT(*) FROM activity_runs prior WHERE prior.owner=r.owner AND prior.activity_id=r.activity_id)=1 THEN 1 ELSE 0 END AS fresh
      FROM commands c JOIN activity_runs r ON r.command_id=c.id JOIN activity_threads a ON a.id=r.activity_id
      WHERE c.conversation_id=? AND c.kind IN ('instruction','result')
      AND c.status='pending' AND json_type(c.payload,'$.prepared') IS NULL
      AND json_type(c.payload,'$.connectorGuide') IS NULL
      AND r.schedule_run_id IS NULL ORDER BY c.rowid`, conversationId);
    if (rows.length < 2) return;
    // Existing work keeps its activity. Only new background wakeups with no prior work
    // may share a batch activity; same-activity receipts can still be combined.
    // Each scheduled occurrence keeps its own execution and result ownership.
    // Reserve room for memory, schedules, delegation and the input's Mod/time Context.
    let bytes = 0;
    const batch = rows.filter(row => {
      if (row.activity_id !== rows[0].activity_id && !(row.fresh && rows[0].fresh)) return false;
      const payload = JSON.parse(row.payload);
      const contexts = (payload.contextAttachments ?? []) as ContextAttachment[];
      const size = Buffer.byteLength(row.payload);
      if ([...String(payload.content)].length > 64000 || contexts.some(item => [...item.content].length > 64000) ||
          bytes + size > 160_000) return false;
      bytes += size; return true;
    });
    if (batch.length < 2 || batch[0].id !== rows[0].id) return;
    const [first, ...rest] = batch;
    const payloads = batch.map(row => JSON.parse(row.payload));
    const allExternalEvents = payloads.every(payload => payload.inputKind === 'external_event' || Boolean(payload.pushSource));
    const earliestReceivedAt = payloads
      .map((payload, index) => typeof payload.receivedAt === 'string' && payload.receivedAt ? payload.receivedAt : batch[index].created_at)
      .sort()[0];
    const contextAttachments: ContextAttachment[] = [{
      id: 'pa:background-inputs', label: '合并的后台资料', content: '以下资料分别属于原输入，按各自要求和工作引用核对处理。', update_format: 'diff',
      data: { inputs: payloads.map((payload, index) => ({ commandId: batch[index].id, content: payload.content, ...(payload.inputKind ? { inputKind: payload.inputKind } : {}), ...(payload.pushSource ? { pushSource: payload.pushSource } : {}), workRefs: payload.workRefs, contextAttachments: payload.contextAttachments ?? [] })) },
    }];
    const { inputKind: _oldKind, pushSource: _oldPush, ...basePayload } = payloads[0];
    store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify({
      ...basePayload,
      ...(earliestReceivedAt ? { receivedAt: earliestReceivedAt } : {}),
      ...(allExternalEvents ? { inputKind: 'external_event' } : {}),
      content: '合并收到以下后台资料。逐项结合最新安排、工作结果及用户要求处理，不重复安排和发布。',
      contextAttachments,
      mergedCommandIds: batch.flatMap((row, index) => [row.id, ...(payloads[index].mergedCommandIds ?? [])]),
    }), first.id);
    for (const row of rest) {
      store.run("UPDATE commands SET status='merged' WHERE id=?", row.id);
      store.run("UPDATE activity_runs SET status='merged',reported=1 WHERE command_id=?", row.id);
      store.run('UPDATE schedule_runs SET command_id=? WHERE command_id=?', first.id, row.id);
      store.run('UPDATE event_decisions SET command_id=? WHERE command_id=?', first.id, row.id);
    }
  });
}
