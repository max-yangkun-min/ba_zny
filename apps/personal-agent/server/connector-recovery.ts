import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolCallInfo } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import { type ConversationRow } from './store.js';
import { effectiveForwardingMode } from './feishu-forwarding-mode.js';
import { completeConnectorCard } from './connector-cards.js';

const singleRequirement = z.object({
  mode:z.enum(['automatic','manual','enable']), identity:z.enum(['bot','user']),
  scopes:z.array(z.string().min(1).max(150)).max(512), required_scopes:z.array(z.string().min(1).max(150)).min(1).max(512),
  next_action:z.string().max(4000), manual_url:z.string().max(2000).optional(),
  connector: z.literal('connector.builtin.feishu'),
  execution_id: z.string().min(1).max(200), request_id: z.string().min(1).max(200),
  connection_id: z.string().min(1).max(200), app_id: z.string().min(1).max(200),
  operation: z.string().min(1).max(100), capabilities: z.array(z.string().min(1).max(100)).min(1).max(512),
});
export const recoveryRequirement = singleRequirement.extend({requirements:z.array(singleRequirement).max(32).optional()});
export function requirementItems(details: string) {
 try {
  const parsed=recoveryRequirement.safeParse(JSON.parse(details));
  return parsed.success ? parsed.data.requirements ?? [parsed.data] : [];
 } catch { return []; }
}
export interface CardRequirement {
  message_id: string; conversation_id: string; tool_call_id: string;
  connection_id: string; app_id: string; operation: string; capabilities: string; started: number; details: string;
}

const sameSet=(a:string[],b:string[])=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());

export function captureConnectorRecovery(engine: Engine, conversation: ConversationRow, tool: ToolCallInfo): boolean {
  if (!['main', 'worker', 'assistant'].includes(conversation.role) || !conversation.ba_id || !tool.result) return true;
  // Only BA's real tool transport may publish a requirement, not document text
  // or the output of a different connector. code_mode attaches trusted inner
  // call requirements outside the program's explicitly printed outputs.
  if (tool.name !== 'code_mode_run') {
    let args: {tool?:string;source?:string};
    try { args=JSON.parse(tool.arguments); } catch { return true; }
    if (tool.name==='lazy_tool_run') {
      try { if (!decodeURIComponent(args.tool||'').startsWith('plugin:connector.builtin.feishu/feishu/')) return true; } catch { return true; }
    } else if (tool.name!=='plugins_run' || args.source!=='plugin:connector.builtin.feishu/feishu') return true;
  }
  const task = conversation.task_id && engine.store.task(conversation.owner, conversation.task_id);
  if (task && ['stopping', 'stopped'].includes(task.status)) return true;
  let value = tool.result;
  try { if (typeof value === 'string') value = JSON.parse(value); } catch { return true; }
  const parsed = z.object({connector_authorizations:z.array(singleRequirement).max(32)}).safeParse(value);
  if (!parsed.success) return true;
  let bound = true;
  for (const r of parsed.data.connector_authorizations) {
    if(r.mode==='automatic' && !r.scopes.length) continue;
    const requirementKey=createHash('sha256').update(JSON.stringify([r.operation,r.identity,[...r.capabilities].sort(),[...r.required_scopes].sort()])).digest('hex');
    const recoveryCallId=tool.id+':'+requirementKey;
    // A main session spans multiple activities. Only BA's exact execution and
    // prepared request may bind this publication; never borrow the latest run.
    let origin;
    try { origin=engine.store.ledger.bind(conversation.id,r.execution_id,r.request_id); } catch { bound = false; continue; }
    engine.store.ledger.source.run(origin,()=>engine.store.transaction(() => {
    const existing=engine.store.get<CardRequirement & {completed:number}>('SELECT r.*,k.completed FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id WHERE r.conversation_id=? AND r.tool_call_id=? AND r.connection_id=?',conversation.id,recoveryCallId,r.connection_id);
    if(existing) {
      if(!existing.completed && requirementItems(existing.details).length) {
        const items=requirementItems(existing.details).map(old=>old.execution_id===r.execution_id&&old.request_id===r.request_id&&old.operation===r.operation&&old.identity===r.identity&&sameSet(old.capabilities,r.capabilities)&&sameSet(old.required_scopes,r.required_scopes)? r:old);
        engine.store.run('UPDATE connector_card_requirements SET details=? WHERE message_id=?',JSON.stringify({...items[0],...(items.length>1?{requirements:items}:{})}),existing.message_id);
      }
      return;
    }
    const completed=engine.store.all<CardRequirement>('SELECT r.* FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id WHERE r.conversation_id=? AND r.connection_id=? AND r.app_id=? AND k.completed=1',conversation.id,r.connection_id,r.app_id);
    if(completed.some(card=>requirementItems(card.details).some(old=>old.execution_id===r.execution_id&&old.request_id===r.request_id&&old.operation===r.operation&&old.identity===r.identity&&JSON.stringify(old.capabilities)===JSON.stringify(r.capabilities)&&JSON.stringify(old.required_scopes)===JSON.stringify(r.required_scopes)))) return;
    // Different tool calls in one execution may report the same missing grant.
    const pending=engine.store.all<CardRequirement>('SELECT r.* FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id WHERE r.conversation_id=? AND r.connection_id=? AND r.app_id=? AND k.completed=0',conversation.id,r.connection_id,r.app_id);
    // One request's repair stays on one publication, regardless of identity or mode.
    const grouped=pending.find(card=>{
      const items=requirementItems(card.details);
      return items.length>0 && items.some(old=>old.execution_id===r.execution_id && old.request_id===r.request_id);
    }) ?? pending.find(card=>{
      const items=requirementItems(card.details);
      // Reuse only the same complete permission set. Keep each request's source
      // in details so completing the shared card resumes its own activity.
      return items.length>0 && items.every(old=>old.identity===r.identity && sameSet(old.required_scopes,r.required_scopes));
    });
    if(grouped) {
      const items=requirementItems(grouped.details);
      const index=items.findIndex(old=>old.execution_id===r.execution_id && old.request_id===r.request_id && old.operation===r.operation && old.identity===r.identity && sameSet(old.capabilities,r.capabilities) && sameSet(old.required_scopes,r.required_scopes));
      if(index>=0) items[index]=r; else if(items.length<32) items.push(r); else return;
      const capabilities=[...new Set(items.flatMap(item=>item.capabilities))];
      engine.store.run('UPDATE connector_card_requirements SET capabilities=?,details=? WHERE message_id=?',JSON.stringify(capabilities),JSON.stringify({...items[0],requirements:items}),grouped.message_id);
      engine.store.event(conversation.owner);
      return;
    }
    if(pending.some(card=>{
      const old=recoveryRequirement.safeParse(JSON.parse(card.details));
      return old.success && old.data.execution_id===r.execution_id && old.data.request_id===r.request_id && old.data.identity===r.identity && sameSet(old.data.capabilities,r.capabilities) && sameSet(old.data.required_scopes,r.required_scopes);
    })) return;
    const messageId = engine.store.insertMessage(conversation.owner, 'assistant', '', [], {source:conversation.id});
    engine.store.run('INSERT INTO connector_cards(message_id,conversation_id,name,label) VALUES(?,?,?,?)',messageId,conversation.id,r.connector,'飞书补充授权');
    engine.store.run('INSERT INTO connector_card_requirements(message_id,conversation_id,tool_call_id,connection_id,app_id,operation,capabilities,details) VALUES(?,?,?,?,?,?,?,?)',messageId,conversation.id,recoveryCallId,r.connection_id,r.app_id,r.operation,JSON.stringify(r.capabilities),JSON.stringify(r));
    // Recovery cards have no text, but always need the owner's attention.
    if(effectiveForwardingMode(engine.store.userPreferences(conversation.owner).feishuMessageSync)!=='off') {
      engine.store.run('INSERT OR IGNORE INTO feishu_forwards(message_id,publication_id,owner,conversation_id) VALUES(?,?,?,?)',messageId,messageId,conversation.owner,conversation.id);
    }
    engine.store.event(conversation.owner);
  }));
  }
  return bound;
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
