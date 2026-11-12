import type { Goals } from './goals.js';
import type { Store } from './store.js';

export function goalHandoff(store: Store, owner: string, conversationId: string) {
  return store.get<{ id: string; conversation_id: string; payload: string }>(`SELECT q.id,q.conversation_id,q.payload FROM commands q,json_each(q.payload,'$.goalRecovery.sources') s
    JOIN conversations c ON c.id=q.conversation_id WHERE q.owner=? AND c.owner=q.owner AND c.role='main' AND s.value=? ORDER BY q.rowid LIMIT 1`, owner, conversationId);
}

/** Recovery is an input with durable provenance, never a decision to retry business work. */
export function recoverGoals(store: Store, goals: Goals) {
  const legacyLead = store.all<{ name: string }>('PRAGMA table_info(goals)').some(c => c.name === 'lead_conversation_id');
  for (const row of store.all<{ owner: string; id: string }>("SELECT owner,id FROM goals WHERE status='active'")) store.transaction(() => {
    const { owner, id: goalId } = row;
    const goal = goals.get(owner, goalId);
    const sources = store.all<{ id: string }>(`SELECT DISTINCT c.id FROM conversations c WHERE c.owner=? AND c.role='goal' AND
      (c.id IN (SELECT requester_conversation_id FROM tasks WHERE owner=? AND goal_id=?)
      OR c.id IN (SELECT conversation_id FROM goal_events WHERE owner=? AND goal_id=?)
      ${legacyLead ? 'OR c.id=(SELECT lead_conversation_id FROM goals WHERE owner=? AND id=?)' : ''})`,
    owner, owner, goalId, owner, goalId, ...(legacyLead ? [owner, goalId] : [])).map(c => c.id);
    const handoffKey = `handoff:${goalId}`;
    const exists = (key: string) => store.get("SELECT id FROM commands WHERE owner=? AND json_extract(payload,'$.goalRecovery.key')=?", owner, key);
    if (sources.length && !exists(handoffKey)) {
      // Keep this input small; full records stay queryable by their durable identities.
      const tasks = store.all('SELECT id,substr(title,1,200) title,status,generation,requester_conversation_id FROM tasks WHERE owner=? AND goal_id=? ORDER BY rowid DESC LIMIT 5', owner, goalId);
      const results = store.all(`SELECT r.command_id,r.activity_id,r.task_id,r.request_id,r.execution_id,r.status,substr(r.output,1,256) outputPreview,substr(r.result,1,256) resultPreview,json_extract(q.payload,'$.taskGeneration') generation FROM activity_runs r JOIN commands q ON q.id=r.command_id
        JOIN tasks t ON t.id=r.task_id WHERE t.owner=? AND t.goal_id=? ORDER BY r.rowid DESC LIMIT 5`, owner, goalId);
      const questions = store.all(`SELECT q.message_id,q.conversation_id,q.tool_call_id,q.status,m.sequence,substr(q.definition,1,512) definitionPreview FROM ask_user_questions q JOIN messages m ON m.id=q.message_id
        WHERE m.owner=? AND q.conversation_id IN (SELECT value FROM json_each(?)) AND q.status IN ('waiting','submitting') ORDER BY m.sequence DESC LIMIT 5`, owner, JSON.stringify(sources));
      const receipts = store.all("SELECT id,conversation_id,kind,status,substr(error,1,256) errorPreview,json_extract(payload,'$.activityId') activityId FROM commands WHERE owner=? AND conversation_id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 5", owner, JSON.stringify(sources));
      store.command(owner, store.main(owner).id, 'instruction', {
        content: '请接管原目标负责人的工作。先核对原任务、真实结果及待答问题，保存目标结论和下一步。正在执行的工作不要重复委派；原问题仍需用户决定，未收到回答不得自行恢复相关业务。原失败仍是失败，不代表已修复。',
        goalRecovery: { key: handoffKey, goalId, sources },
        contextAttachments: [{ id: handoffKey, label: '目标工作交接', content: '原负责人已退役。以下是原工作来源；旧问题不是当前会话的新原生提问。以下各类仅列最近 5 条与截取的预览，不是完整历史。按 goalId 用 query_work_records(kind="goal")、kind="goal-timeline" 读取完整目标与行动，按 taskId 用 kind="task" 分页读取原始结果，按问题 sequence 用 kind="message" 读取完整问题，按原会话编号用 kind="conversation" 核对历史。', data: { goal: { id: goal.id, title: goal.title, status: goal.status, continuation: goal.continuation }, tasks, results, questions, receipts } }],
      });
      return;
    }
    const handoff = store.get<{ created_at: string }>("SELECT created_at FROM commands WHERE owner=? AND json_extract(payload,'$.goalRecovery.key')=?", owner, handoffKey);
    // The handoff already carries these old results; wait for its business decision.
    if (handoff && (!goal.continuation || goal.continuation.checkedAt <= handoff.created_at)) return;
    if (!goal.continuation?.waitingFor) return;
    // Any current work or unanswered question is a real wait. Never infer this from waitingFor prose.
    if (store.get("SELECT id FROM tasks WHERE owner=? AND goal_id=? AND status IN ('queued','running','waiting','stopping') LIMIT 1", owner, goalId)) return;
    const results = store.all<{ command_id: string; activity_id: string; task_id: string; execution_id: string; outputPreview: string; resultPreview: string; status: string; receipt_id: string; receipt_status: string }>(`SELECT DISTINCT r.command_id,r.activity_id,r.task_id,r.execution_id,r.status,substr(r.output,1,256) outputPreview,substr(r.result,1,256) resultPreview,q.id receipt_id,q.status receipt_status FROM activity_runs r
      JOIN tasks t ON t.id=r.task_id JOIN commands input ON input.id=r.command_id
      JOIN commands q ON q.owner=r.owner AND q.kind='result'
      JOIN json_tree(q.payload,'$.contextAttachments') a ON a.key='commandId' AND a.value=r.command_id
      WHERE t.owner=? AND t.goal_id=? AND json_extract(input.payload,'$.taskGeneration')=t.generation
      AND r.status IN ('completed','failed','interrupted') AND q.created_at>?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM goal_action_tasks link WHERE link.task_id=t.id AND link.generation=t.generation AND link.action_id=?))
      ORDER BY r.rowid`, owner, goalId, goal.continuation.checkedAt ?? '', goal.continuation.actionId ?? null, goal.continuation.actionId ?? null);
    for (const result of results) {
      const carrier = result.receipt_status === 'merged' ? store.get<{ id: string; status: string }>(`SELECT q.id,q.status FROM commands q,json_each(q.payload,'$.mergedCommandIds') m
        WHERE q.owner=? AND m.value=? AND q.status<>'merged'`, owner, result.receipt_id) : { id: result.receipt_id, status: result.receipt_status };
      if (!carrier || ['pending','uncertain'].includes(carrier.status)) continue;
      const handled = store.ledger.run(carrier.id);
      if (!['failed','cancelled'].includes(carrier.status) && !['completed','failed','interrupted'].includes(handled?.status ?? '')) continue;
      if (store.get(`SELECT q.message_id FROM ask_user_questions q JOIN activity_publications p ON p.message_id=q.message_id
        WHERE p.owner=? AND p.activity_id=? AND q.status IN ('waiting','submitting')`, owner, result.activity_id)) continue;
      // Legacy questions predate publication provenance; the handoff preserves them and blocks business recovery.
      if (sources.length && store.get("SELECT message_id FROM ask_user_questions WHERE conversation_id IN (SELECT value FROM json_each(?)) AND status IN ('waiting','submitting')", JSON.stringify(sources))) continue;
      const key = `wait:${goalId}:${goal.continuation.checkedAt}:${result.command_id}`;
      if (exists(key)) continue;
      store.command(owner, store.main(owner).id, 'instruction', {
        content: '目标仍记录等待执行，但关联执行及其回执处理已结束。请核对真实结果与原行动，决定是否继续或等待用户，并保存目标结论；不要直接重复委派。',
        activityId: result.activity_id, goalRecovery: { key, goalId },
        contextAttachments: [{ id: key, label: '目标等待核对', content: '执行终态不等于业务完成。以下结果只是截取的预览。按 task_id 用 query_work_records(kind="task") 查询原始结果，按 goal.id 用 kind="goal" 查询完整目标。', data: { goal: { id: goal.id, title: goal.title, status: goal.status, continuation: goal.continuation }, ...result } }],
      });
    }
  });
}
