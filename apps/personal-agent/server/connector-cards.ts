import type { ConnectorAuthorization, ConnectorAuthorizationOptions } from '@blade-hq/agent-client';
import { cardRequirement, requirementItems, recoveryRequirement } from './connector-recovery.js';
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
  try { const view = projectConnection(await engine.blade.client(owner).json<unknown>('GET', connectionPath(name))); engine.wake(); return view; }
  catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '无法读取连接状态，连接器可能已移除，请刷新或重新创建。' }); }
}
function source(engine: Engine, owner: string, card: Card) {
  const conversation = engine.store.conversation(card.conversation_id);
  if (!conversation || conversation.owner !== owner || !conversation.ba_id) throw new TRPCError({ code: 'NOT_FOUND', message: '原任务已结束或重置，请重新发起连接。' });
  const task = conversation.task_id ? engine.store.task(owner, conversation.task_id) : undefined;
  if (conversation.task_id && (!task || task.status === 'stopped' || task.status === 'stopping')) throw new TRPCError({ code: 'CONFLICT', message: '原任务已停止，请在新的对话请求连接。' });
  return conversation;
}
async function recoveryStatus(engine: Engine, owner: string, messageId: string, check = false, current?: ConnectorAuthorization) {
 const required = cardRequirement(engine,messageId);
 if (!required) return undefined;
 const client = engine.blade.client(owner);
 const view = current ?? (check ? await client.connectors.authorize('connector.builtin.feishu','check') : await client.connectors.authorization('connector.builtin.feishu'));
 const same = view.connection_id === required.connection_id && view.app_id === required.app_id;
 const capabilities: string[] = JSON.parse(required.capabilities);
 const items=requirementItems(required.details);
 const exact=items.length>0 && items.every(details=>details.capabilities.every(id=>view.capabilities?.some(cap=>cap.id===id&&cap.identity===details.identity)));
 const automaticItems=exact?items.filter(item=>item.mode==='automatic'&&!requirementAvailable(view,item)):[];
 const automaticCapabilities=[...new Set(automaticItems.flatMap(item=>item.capabilities))];
 // Application registration needs the owner even when a user item came first.
 const identity=(automaticItems.find(item=>item.identity==='bot')??automaticItems[0]??items[0])?.identity||'';
 const mode=!exact?'manual' as const:automaticCapabilities.length?'automatic' as const:items.some(item=>item.mode==='manual')?'manual' as const:items[0]?.mode||'manual' as const;
 const nextAction=!exact?'本次卡片缺少可核验的精确权限信息，或权限要求已变化。请重新发起原操作；暂不生成二维码。':[...new Set(items.map(item=>item.next_action))].join('；');
 const ready = same && exact && view.enabled !== false && items.every(item=>requirementAvailable(view,item));
 return {requirementDetails:required.details,authorizationRequired:true as const,mode,nextAction,identity,scopes:items.flatMap(item=>item.scopes),requiredScopes:items.flatMap(item=>item.required_scopes),manualURL:items[0]?.manual_url||'',exact,capabilities,automaticCapabilities,ready,connectionChanged:!same, reason:!same?'连接已更换，请重新发起原任务。':view.enabled===false?'连接已停用，请先在连接器中启用。':view.capabilities?.filter(cap=>capabilities.includes(cap.id)&&cap.status!=='available').map(cap=>cap.reason||cap.next_action||cap.name).join('；')||'',view};
}
function requirementAvailable(view: ConnectorAuthorization, item: ReturnType<typeof requirementItems>[number]) {
 return item.capabilities.every(id=>view.capabilities?.some(cap=>cap.id===id&&cap.identity===item.identity&&cap.status==='available'));
}
export async function readConnectorCard(engine: Engine, owner: string, messageId: string) {
 const card = ownedCard(engine,owner,messageId);
 if (!card.completed) source(engine,owner,card);
 const recovery = await recoveryStatus(engine,owner,messageId);
 if (recovery) {
  const capabilityNames=recovery.view.capabilities?.filter(cap=>recovery.capabilities.includes(cap.id)).map(cap=>cap.name)??[];
  const work=(recovery.automaticCapabilities.length?recovery.view.capabilities?.filter(cap=>recovery.automaticCapabilities.includes(cap.id)).map(cap=>cap.name):capabilityNames)?.join('、') || '完成本次操作';
  const authorizationDescription=recovery.identity==='bot' ? `需应用所有者扫码开通飞书应用权限，让助手能够${work}。` : `助手需要你同意，才能${work}。`;
  return {authorizationDescription,name:card.name,label:card.label,completed:!!card.completed,status:recovery.ready?'connected' as const:'auth_required' as const,authorizationRequired:true,capabilities:recovery.automaticCapabilities.length?recovery.automaticCapabilities:recovery.capabilities,ready:recovery.ready,connectionChanged:recovery.connectionChanged,reason:recovery.reason,mode:recovery.mode,nextAction:recovery.nextAction,identity:recovery.identity,scopes:recovery.scopes,manualURL:recovery.manualURL,capabilityNames,permissionNames:recovery.view.permissions?.filter(permission=>permission.identity===recovery.identity&&recovery.requiredScopes.includes(permission.scope)).map(permission=>permission.name)??[]};
 }

 const view=await connection(engine,owner,card.name);
 return {name:card.name,label:card.label,completed:!!card.completed,status:view.connection.status,authorizationRequired:false,capabilities:[] as string[],ready:view.connection.status==='connected',connectionChanged:false,reason:'',capabilityNames:[] as string[],mode:'automatic' as const,nextAction:'',identity:'',scopes:[] as string[],manualURL:''};
}
export async function assertCardAuthorization(engine: Engine,owner: string,messageId: string,request = false) {
 const card=ownedCard(engine,owner,messageId); source(engine,owner,card);
 const required=cardRequirement(engine,messageId);
 if (card.completed) throw new TRPCError({code:'CONFLICT',message:'本次补授权已结束，请重新发起操作。'});
 // 普通连接卡片没有飞书补授权记录，仍必须核对所有者、原任务与完成状态。
 if (!required) return undefined;
 const recovery=await recoveryStatus(engine,owner,messageId);
 if (!recovery || recovery.connectionChanged) throw new TRPCError({code:'CONFLICT',message:'连接已更换，请重新发起原任务。'});
 if(request && (!recovery.exact || recovery.mode==='manual')) throw new TRPCError({code:'PRECONDITION_FAILED',message:recovery.nextAction});
 return required;
}
// Serialize web and forwarding starts so both observe the same upstream attempt.
const authorizationStarts = new WeakMap<Engine, Map<string, Promise<ConnectorAuthorization>>>();
export async function startCardAuthorization(engine: Engine, owner: string, messageId: string, name: string, options: ConnectorAuthorizationOptions = {}) {
 let pending=authorizationStarts.get(engine);
 if(!pending) {pending=new Map();authorizationStarts.set(engine,pending);}
 const key=JSON.stringify([owner,name]);
 const previous=pending.get(key);
 const work=(previous?previous.catch(()=>{}):Promise.resolve()).then(()=>startAuthorization(engine,owner,messageId,name,options));
 pending.set(key,work);
 try {return await work;} finally {if(pending.get(key)===work)pending.delete(key);}
}
async function startAuthorization(engine: Engine, owner: string, messageId: string, name: string, options: ConnectorAuthorizationOptions): Promise<ConnectorAuthorization> {
 const required=await assertCardAuthorization(engine,owner,messageId,true);
 if(ownedCard(engine,owner,messageId).name!==name) throw new TRPCError({code:'BAD_REQUEST',message:'授权任务不属于此连接器'});
 const client=engine.blade.client(owner);
 const view=await client.connectors.authorization(name);
 if(required && (view.connection_id!==required.connection_id || view.app_id!==required.app_id)) throw new TRPCError({code:'CONFLICT',message:'连接已更换，请重新发起原任务。'});
 const focus:string[]=required?(await recoveryStatus(engine,owner,messageId,false,view))!.automaticCapabilities:options.capabilities??[];
 // selected_capabilities is the enabled set, not proof of the current attempt's scope.
 const active=(!!view.authorization_url || view.current_step?.state==='verifying') && (!view.expires_at || view.expires_at>Date.now()/1000);
 if(active) {
  if(!view.error && (!focus.length || focus.every(id=>view.authorization_result?.capabilities.includes(id)))) {
   engine.store.run('UPDATE connector_card_requirements SET started=1 WHERE message_id=?',messageId);
   engine.wake();return view;
  }
  if(!required || !required.started || !view.authorization_result?.capabilities.length || !view.authorization_result.capabilities.every(id=>(JSON.parse(required.capabilities) as string[]).includes(id))) return {...view,authorization_url:undefined,error:{code:'AUTHORIZATION_IN_PROGRESS',message:'请先完成上一条授权，或等待其过期，再点击“重新开始本次授权”。可暂时关闭此窗口，已有能力继续可用。',retryable:true,trace_id:''}};
 }
 const capabilities=new Set(focus);
 const included=[messageId];
 if(required) {
  const cards=engine.store.all<{message_id:string}>('SELECT r.message_id FROM connector_card_requirements r JOIN connector_cards k ON k.message_id=r.message_id JOIN messages m ON m.id=r.message_id WHERE m.owner=? AND k.name=? AND k.completed=0 AND r.connection_id=? AND r.app_id=?',owner,name,required.connection_id,required.app_id);
  for(const candidate of cards) {
   // Only live cards with unchanged exact permissions may enlarge this consent.
   try {source(engine,owner,ownedCard(engine,owner,candidate.message_id));} catch {continue;}
   const recovery=await recoveryStatus(engine,owner,candidate.message_id,false,view);
   if(recovery?.exact && recovery.mode==='automatic' && !recovery.ready) {for(const id of recovery.automaticCapabilities) capabilities.add(id);included.push(candidate.message_id);}
  }
 }
 const result=await client.connectors.authorize(name,'authorize',undefined,{...options,...(required?{
  capabilities:[...capabilities],expected_connection_id:required.connection_id,
 }:{})});
 // Every card folded into this consent must be finished by the background check.
 if(!result.error) for(const id of new Set(included)) engine.store.run('UPDATE connector_card_requirements SET started=1 WHERE message_id=?',id);
 engine.wake();
 return result;
}
// Explicit rechecks refresh the processing route from SW, so an administrator's
// completed action can become user consent or local enablement without a new card.
export async function refreshCardAuthorization(engine: Engine,owner: string,messageId: string) {
 const required=await assertCardAuthorization(engine,owner,messageId);
 if (!required) return;
 const items=requirementItems(required.details);
 if(!items.length) return;
 const plan=await engine.blade.client(owner).connectors.authorizationPlan('connector.builtin.feishu',items.flatMap(item=>item.capabilities));
 const sameSet=(a:string[],b:string[])=>[...a].sort().join(' ')===[...b].sort().join(' ');
 const updated=items.map(old=>{
  const item=plan.recovery_requirements?.find(item=>item.connection_id===old.connection_id&&item.app_id===old.app_id&&item.identity===old.identity&&sameSet(item.capabilities,old.capabilities)&&sameSet(item.required_scopes,old.required_scopes));
  return item?{...old,...item,operation:old.operation}:old;
 });
 engine.store.run('UPDATE connector_card_requirements SET details=?,started=1 WHERE message_id=?',JSON.stringify({...updated[0],...(updated.length>1?{requirements:updated}:{})}),messageId);
}
const completions = new WeakMap<Engine, Map<string, Promise<unknown>>>();
export async function completeConnectorCard(engine: Engine, owner: string, messageId: string) {
  const key=ownedCard(engine,owner,messageId).conversation_id;
  let pending=completions.get(engine);
  if(!pending) {pending=new Map();completions.set(engine,pending);}
  const previous=pending.get(key) ?? Promise.resolve();
  const work=previous.catch(()=>{}).then(()=>completeCards(engine,owner,messageId));
  pending.set(key,work);
  try {return await work;} finally {if(pending.get(key)===work)pending.delete(key);}
}
async function completeCards(engine: Engine, owner: string, messageId: string) {
  const card = ownedCard(engine, owner, messageId);
  if (card.completed) return { completed: true };
  const conversation = source(engine, owner, card);
  const recovery=await recoveryStatus(engine,owner,messageId,true);
  if (recovery && !recovery.ready) throw new TRPCError({code:'CONFLICT',message:'本次操作所需权限尚未开通，请先完成补充授权。'+(recovery.reason||'')});
  const group=[{card,recovery}];
  let finished: ConnectorAuthorization | undefined;
  if(recovery) {
    const required=cardRequirement(engine,messageId)!;
    const original=recoveryRequirement.parse(JSON.parse(required.details));
    const peers=engine.store.all<Card>('SELECT k.* FROM connector_cards k JOIN connector_card_requirements r ON r.message_id=k.message_id WHERE k.conversation_id=? AND k.name=? AND k.completed=0 AND r.connection_id=? AND r.app_id=? AND k.message_id<>?',card.conversation_id,card.name,required.connection_id,required.app_id,messageId);
    for(const peer of peers) {
      const details=recoveryRequirement.safeParse(JSON.parse(cardRequirement(engine,peer.message_id)!.details));
      if(!details.success || details.data.execution_id!==original.execution_id || details.data.request_id!==original.request_id) continue;
      const status=await recoveryStatus(engine,owner,peer.message_id,false,recovery.view);
      if(status?.ready)group.push({card:peer,recovery:status});
    }
    finished=await engine.blade.client(owner).connectors.authorize(card.name,'finish',undefined,{capabilities:[...new Set([...(recovery.view.selected_capabilities??[]),...group.flatMap(item=>item.recovery?.capabilities??[])])],enable:recovery.view.enabled,expected_connection_id:required.connection_id});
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
    const requests = new Map<string, {origin:{activityId:string;commandId:string};items:ReturnType<typeof requirementItems>}>();
    if(finished) for(const entry of group) {
      const required=cardRequirement(engine,entry.card.message_id);
      const items=required?requirementItems(required.details):[];
      if(!required || required.connection_id!==finished.connection_id || required.app_id!==finished.app_id || !items.length) {
        throw new TRPCError({code:'CONFLICT',message:'权限要求已更新，请重新核验。'});
      }
      for(const item of items) {
        if(!requirementAvailable(finished,item)) throw new TRPCError({code:'CONFLICT',message:'权限要求已更新，请重新核验。'});
        const key=JSON.stringify([item.execution_id,item.request_id]);
        if(!requests.has(key)) requests.set(key,{origin:engine.store.ledger.bind(conversation.id,item.execution_id,item.request_id),items:[]});
        requests.get(key)!.items.push(item);
      }
    }
    const publication = engine.store.get<{ activity_id: string; command_id: string }>('SELECT activity_id,command_id FROM activity_publications WHERE owner=? AND message_id=?', owner, messageId);
    const resume = (items:ReturnType<typeof requirementItems>) => {
      const content = `用户已通过授权卡片完成连接，来源 ${card.name} 已在当前会话启用。请继续用户原来授权的任务；不要重复已完成的业务操作。${items.length ? ` 本次已核验操作 ${[...new Set(items.map(item=>item.operation))].join(",")} 所需能力 ${[...new Set(items.flatMap(item=>item.capabilities))].join(",")}。使用原操作幂等标识重试明确未执行的操作；部分成功仅处理失败项，不能整体重放；执行结果未知时先查回执。` : ""}`;
      if (!conversation.task_id) return engine.store.command(owner, conversation.id, 'instruction', { content });
      return engine.delegation.append(owner, conversation.task_id, content);
    };
    for(const item of group) engine.store.run('UPDATE connector_cards SET completed=1 WHERE message_id=?', item.card.message_id);
    if(requests.size) for(const request of requests.values()) engine.store.ledger.source.run(request.origin,()=>resume(request.items));
    else if(publication) engine.store.ledger.source.run({activityId:publication.activity_id,commandId:publication.command_id},()=>resume([]));
    else resume([]);
    engine.store.event(owner);
  });
  engine.wake();
  return { completed: true };
}
