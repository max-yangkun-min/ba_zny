import { cardRequirement } from './connector-recovery.js';
import { TRPCError } from '@trpc/server';
import type { Engine } from './engine.js';
import { connectionPath, projectConnection } from './connectors.js';

interface Card { message_id: string; conversation_id: string; name: string; label: string; completed: number }
function ownedCard(engine: Engine, owner: string, messageId: string): Card {
  const card = engine.store.get<Card>('SELECT k.* FROM connector_cards k JOIN messages m ON m.id=k.message_id WHERE m.owner=? AND k.message_id=?', owner, messageId);
  if (!card) throw new TRPCError({ code: 'NOT_FOUND', message: '授权卡片不存在，请重新发起连接。' });
  return card;
}
async function connection(engine: Engine, owner: string, name: string) {
  try { return projectConnection(await engine.blade.client(owner).json<unknown>('GET', connectionPath(name))); }
  catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '无法读取连接状态，连接器可能已移除，请刷新或重新创建。' }); }
}
function source(engine: Engine, owner: string, card: Card) {
  const conversation = engine.store.conversation(card.conversation_id);
  if (!conversation || conversation.owner !== owner || !conversation.ba_id) throw new TRPCError({ code: 'NOT_FOUND', message: '原任务已结束或重置，请重新发起连接。' });
  const task = conversation.task_id ? engine.store.task(owner, conversation.task_id) : undefined;
  if (conversation.task_id && (!task || task.status === 'stopped' || task.status === 'stopping')) throw new TRPCError({ code: 'CONFLICT', message: '原任务已停止，请在新的对话请求连接。' });
  return conversation;
}
async function recoveryStatus(engine: Engine, owner: string, messageId: string, check = false) {
 const required = cardRequirement(engine,messageId);
 if (!required) return undefined;
 const client = engine.blade.client(owner);
 const view = check ? await client.connectors.authorize('connector.builtin.feishu','check') : await client.connectors.authorization('connector.builtin.feishu');
 const same = view.connection_id === required.connection_id && view.app_id === required.app_id;
 const capabilities: string[] = JSON.parse(required.capabilities);
 const ready = same && view.enabled !== false && capabilities.every(id => view.capabilities?.some(cap => cap.id === id && cap.status === 'available'));
 return {authorizationRequired:true as const,capabilities,ready,connectionChanged:!same, reason:!same?'连接已更换，请重新发起原任务。':view.enabled===false?'连接已停用，请先在连接器中启用。':view.capabilities?.filter(cap=>capabilities.includes(cap.id)&&cap.status!=='available').map(cap=>cap.reason||cap.next_action||cap.name).join('；')||'',view};
}
export async function readConnectorCard(engine: Engine, owner: string, messageId: string) {
 const card = ownedCard(engine,owner,messageId);
 if (!card.completed) source(engine,owner,card);
 const recovery = await recoveryStatus(engine,owner,messageId);
 if (recovery) return {name:card.name,label:card.label,completed:!!card.completed,status:recovery.ready?'connected' as const:'auth_required' as const,authorizationRequired:true,capabilities:recovery.capabilities,ready:recovery.ready,connectionChanged:recovery.connectionChanged,reason:recovery.reason};
 const view=await connection(engine,owner,card.name);
 return {name:card.name,label:card.label,completed:!!card.completed,status:view.connection.status,authorizationRequired:false,capabilities:[] as string[],ready:view.connection.status==='connected',connectionChanged:false,reason:''};
}
export async function assertCardAuthorization(engine: Engine,owner: string,messageId: string) {
 const card=ownedCard(engine,owner,messageId); source(engine,owner,card);
 const required=cardRequirement(engine,messageId);
 if (!required || card.completed) throw new TRPCError({code:'CONFLICT',message:'本次补授权已结束，请重新发起操作。'});
 const recovery=await recoveryStatus(engine,owner,messageId);
 if (!recovery || recovery.connectionChanged) throw new TRPCError({code:'CONFLICT',message:'连接已更换，请重新发起原任务。'});
 return required;
}
export async function completeConnectorCard(engine: Engine, owner: string, messageId: string) {
  const card = ownedCard(engine, owner, messageId);
  if (card.completed) return { completed: true };
  const conversation = source(engine, owner, card);
  const recovery=await recoveryStatus(engine,owner,messageId,true);
  if (recovery && !recovery.ready) throw new TRPCError({code:'CONFLICT',message:'本次操作所需权限尚未开通，请先完成补充授权。'+(recovery.reason||'')});
  if(recovery) {
    const required=cardRequirement(engine,messageId)!;
    const finished=await engine.blade.client(owner).connectors.authorize(card.name,'finish',undefined,{capabilities:[...new Set([...(recovery.view.selected_capabilities??[]),...recovery.capabilities])],enable:recovery.view.enabled,expected_connection_id:required.connection_id});
    if(finished.error||finished.connection_id!==required.connection_id||finished.app_id!==required.app_id||finished.enabled===false) throw new TRPCError({code:'CONFLICT',message:'本次补授权尚未确认完成，请重试。'});
  }
  const view = await connection(engine, owner, card.name);
  if (view.connection.status !== 'connected') throw new TRPCError({ code: 'CONFLICT', message: '尚未确认连接成功，请先完成授权。' });
  try { await engine.blade.client(owner).sessions.setSessionPluginActivation(conversation.ba_id!, card.name, true); }
  catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '账号已连接，任务启用尚未确认，请重试继续。' }); }
  engine.store.transaction(() => {
    const current = ownedCard(engine, owner, messageId);
    if (current.completed) return;
    source(engine, owner, card);
    const content = `用户已通过授权卡片完成连接，来源 ${card.name} 已在当前会话启用。请继续用户原来授权的任务；不要重复已完成的业务操作。${recovery ? ` 本次已核验操作 ${cardRequirement(engine,messageId)!.operation} 所需能力 ${recovery.capabilities.join(",")}。使用原操作幂等标识重试明确未执行的操作；执行结果未知时先查回执。` : ""}`;
    engine.store.run('UPDATE connector_cards SET completed=1 WHERE message_id=?', messageId);
    const origin = engine.store.get<{ activity_id: string; command_id: string }>('SELECT activity_id,command_id FROM activity_publications WHERE owner=? AND message_id=?', owner, messageId);
    const resume = () => {
      if (!conversation.task_id) return engine.store.command(owner, conversation.id, 'instruction', { content });
      const actionId = engine.goals.taskActionId(owner, conversation.task_id);
      const task = engine.delegation.append(owner, conversation.task_id, content);
      if (actionId) engine.goals.bindAction(owner, actionId, conversation.task_id, conversation.id);
      return task;
    };
    if (origin) engine.store.ledger.source.run({ activityId: origin.activity_id, commandId: origin.command_id }, resume);
    else resume();
    engine.store.event(owner);
  });
  engine.wake();
  return { completed: true };
}
