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
export async function readConnectorCard(engine: Engine, owner: string, messageId: string) {
  const card = ownedCard(engine, owner, messageId);
  if (!card.completed) source(engine, owner, card);
  const view = await connection(engine, owner, card.name);
  return { name: card.name, label: card.label, completed: !!card.completed, status: view.connection.status };
}
export async function completeConnectorCard(engine: Engine, owner: string, messageId: string) {
  const card = ownedCard(engine, owner, messageId);
  if (card.completed) return { completed: true };
  const conversation = source(engine, owner, card);
  const view = await connection(engine, owner, card.name);
  if (view.connection.status !== 'connected') throw new TRPCError({ code: 'CONFLICT', message: '尚未确认连接成功，请先完成授权。' });
  try { await engine.blade.client(owner).sessions.setSessionPluginActivation(conversation.ba_id!, card.name, true); }
  catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '账号已连接，任务启用尚未确认，请重试继续。' }); }
  engine.store.transaction(() => {
    const current = ownedCard(engine, owner, messageId);
    if (current.completed) return;
    source(engine, owner, card);
    const content = `用户已通过授权卡片完成连接，来源 ${card.name} 已在当前会话启用。请继续用户原来授权的任务；不要重复已完成的业务操作。`;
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
