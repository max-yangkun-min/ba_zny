import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolCallInfo } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import { type ConversationRow } from './store.js';
import { completeConnectorCard } from './connector-cards.js';

export const recoveryRequirement = z.object({
  mode:z.enum(['automatic','manual','enable']), identity:z.enum(['bot','user']),
  scopes:z.array(z.string().min(1).max(150)).max(512), required_scopes:z.array(z.string().min(1).max(150)).min(1).max(512),
  next_action:z.string().max(4000), manual_url:z.string().max(2000).optional(),
  connector: z.literal('connector.builtin.feishu'),
  execution_id: z.string().min(1).max(200), request_id: z.string().min(1).max(200),
  connection_id: z.string().min(1).max(200), app_id: z.string().min(1).max(200),
  operation: z.string().min(1).max(100), capabilities: z.array(z.string().min(1).max(100)).min(1).max(512),
});
export interface CardRequirement {
  message_id: string; conversation_id: string; tool_call_id: string;
  connection_id: string; app_id: string; operation: string; capabilities: string; started: number; details: string;
}

export function captureConnectorRecovery(engine: Engine, conversation: ConversationRow, tool: ToolCallInfo) {
  if (!['main', 'worker', 'assistant'].includes(conversation.role) || !conversation.ba_id || !tool.result) return;
  // Only BA's real tool transport may publish a requirement, not document text
  // or the output of a different connector. code_mode attaches trusted inner
  // call requirements outside the program's explicitly printed outputs.
  if (tool.name !== 'code_mode_run') {
    let args: {tool?:string;source?:string};
    try { args=JSON.parse(tool.arguments); } catch { return; }
    if (tool.name==='lazy_tool_run') {
      try { if (!decodeURIComponent(args.tool||'').startsWith('plugin:connector.builtin.feishu/feishu/')) return; } catch { return; }
    } else if (tool.name!=='plugins_run' || args.source!=='plugin:connector.builtin.feishu/feishu') return;
  }
  const task = conversation.task_id && engine.store.task(conversation.owner, conversation.task_id);
  if (task && ['stopping', 'stopped'].includes(task.status)) return;
  let value = tool.result;
  try { if (typeof value === 'string') value = JSON.parse(value); } catch { return; }
  const parsed = z.object({connector_authorizations:z.array(recoveryRequirement).max(32)}).safeParse(value);
  if (!parsed.success) return;
  for (const r of parsed.data.connector_authorizations) {
    if(r.mode==='automatic' && !r.scopes.length) continue;
    const requirementKey=createHash('sha256').update(JSON.stringify([r.operation,r.identity,[...r.capabilities].sort(),[...r.required_scopes].sort()])).digest('hex');
    const recoveryCallId=tool.id+':'+requirementKey;
    // A main session spans multiple activities. Only BA's exact execution and
    // prepared request may bind this publication; never borrow the latest run.
    let origin;
    try { origin=engine.store.ledger.bind(conversation.id,r.execution_id,r.request_id); } catch { continue; }
    engine.store.ledger.source.run(origin,()=>engine.store.transaction(() => {
    const existing=engine.store.get<CardRequirement & {completed:number}>('SELECT r.*,k.completed FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id WHERE r.conversation_id=? AND r.tool_call_id=? AND r.connection_id=?',conversation.id,recoveryCallId,r.connection_id);
    if(existing) {
      if(!existing.completed) engine.store.run('UPDATE connector_card_requirements SET details=? WHERE message_id=?',JSON.stringify(r),existing.message_id);
      return;
    }
    const messageId = engine.store.insertMessage(conversation.owner, 'assistant', '', [], {source:conversation.id});
    engine.store.run('INSERT INTO connector_cards(message_id,conversation_id,name,label) VALUES(?,?,?,?)',messageId,conversation.id,r.connector,'飞书补充授权');
    engine.store.run('INSERT INTO connector_card_requirements(message_id,conversation_id,tool_call_id,connection_id,app_id,operation,capabilities,details) VALUES(?,?,?,?,?,?,?,?)',messageId,conversation.id,recoveryCallId,r.connection_id,r.app_id,r.operation,JSON.stringify(r.capabilities),JSON.stringify(r));
    engine.store.event(conversation.owner);
  }));
  }
}

export function cardRequirement(engine: Engine, messageId: string) {
  return engine.store.get<CardRequirement>('SELECT * FROM connector_card_requirements WHERE message_id=?',messageId);
}

const recoveryCursors = new WeakMap<Engine, string>();

// Continue the existing consent attempt after a refresh or closed dialog. This
// never creates a new grant, and never runs or replays the business operation.
export async function reconcileConnectorRecoveries(engine: Engine) {
  const query=`SELECT r.*,m.owner FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id JOIN messages m ON m.id=r.message_id WHERE r.started=1 AND k.completed=0 AND r.message_id>? ORDER BY r.message_id LIMIT 5`;
  // Advance even when a card belongs to a stopped task, a replaced connection,
  // a disabled connector, or a temporary upstream failure. Every pending card
  // gets a turn without an unbounded batch or permanent head-of-line blocking.
  let cards=engine.store.all<CardRequirement & {owner:string}>(query,recoveryCursors.get(engine)||'');
  if(!cards.length) cards=engine.store.all<CardRequirement & {owner:string}>(query,'');
  if(cards.length) recoveryCursors.set(engine,cards[cards.length-1].message_id);
  for (const card of cards) {
    if (engine.isResetting(card.owner)) continue;
    const conversation=engine.store.conversation(card.conversation_id);
    if (!conversation) continue;
    const task=conversation.task_id && engine.store.task(card.owner,conversation.task_id);
    if(task && ['stopped','stopping'].includes(task.status)) continue;
    try {
      const client=engine.blade.client(card.owner);
      let view=await client.connectors.authorization('connector.builtin.feishu');
      if(view.connection_id!==card.connection_id || view.app_id!==card.app_id || view.enabled===false) continue;
      if(view.authorization_url || view.current_step?.state==='verifying') {
        view=await client.connectors.authorize('connector.builtin.feishu','poll',undefined,{attempt_id:view.attempt_id,expected_connection_id:card.connection_id});
      }
      if(view.error || view.authorization_url || view.current_step?.state==='verifying') continue;
      const capabilities:string[]=JSON.parse(card.capabilities);
      if(!capabilities.every(id=>view.capabilities?.some(cap=>cap.id===id&&cap.status==='available'))) continue;
      await completeConnectorCard(engine,card.owner,card.message_id);
    } catch { /* Keep the same card pending for an explicit retry or later check. */ }
  }
}
