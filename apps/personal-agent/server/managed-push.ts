import { type ConnectorPushSettings, type ConnectorPushSettingsResult, type ConnectorAuthorization } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';

// Expected capability absence is distinct from transport and write failures.
export class PushFrequencyUnavailable extends Error {}

export type ManagedPushState = 'enabled'|'paused'|'not_bound'|'disconnected'|'unverified';

// One bounded read, no retry. Ordinary push addresses never use this dependency.
export function currentManagedAuthorization(engine: Engine, owner: string, connectorName: string) {
  return readAuthorization(signal => engine.blade.client(owner).connectors.authorization(connectorName,{signal}));
}

export async function readAuthorization<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<undefined>(resolve => { timer=setTimeout(()=>{controller.abort();resolve(undefined)},1500) }),
    ]);
  } catch { return undefined; }
  finally { if(timer) clearTimeout(timer); }
}

export function managedPushState(view: ConnectorAuthorization|undefined, connectionId: string, bound = true): ManagedPushState {
  if (!view) return 'unverified';
  if (view.phase==='disconnected' && !view.connection_id && (!view.error || view.error.code==='CONNECTION_NOT_FOUND')) return 'disconnected';
  if (view.error) return 'unverified';
  if (view.connection_id !== connectionId) return view.connection_id || view.phase==='disconnected' ? 'disconnected' : 'unverified';
  if (!bound) return 'not_bound';
  return view.subscription_state==='paused' ? 'paused' : view.subscription_state==='enabled' || view.delivery_bound && view.subscription_state===undefined ? 'enabled' : 'not_bound';
}

export async function managedPushEndpoints(engine: Engine, owner: string) {
  const tokens = engine.store.pushTokens(owner);
  const names = [...new Set(tokens.flatMap(token => token.connector_name ? [token.connector_name] : []))];
  const views = new Map(await Promise.all(names.map(async name => [name, await currentManagedAuthorization(engine,owner,name)] as const)));
  const frequencies = new Map<string, ReturnType<typeof readPushSettings>>();
  return (await Promise.all(tokens.map(async item=>{
    const state = item.connection_id ? managedPushState(views.get(item.connector_name!),item.connection_id,item.bound) : undefined;
    // Only authoritative absence/replacement cleans an explicitly owned token.
    // A timeout or failed permission check must never become credential deletion.
    if (item.connection_id && state==='disconnected') {
      engine.store.deleteManagedPushToken(owner,item.connection_id);
      return [];
    }
    const key = `${item.connector_name}:${item.connection_id}`;
    if (item.connection_id && item.connector_name && !frequencies.has(key)) frequencies.set(key, readPushSettings(engine, owner, item.connector_name, item.connection_id));
    const frequency = await frequencies.get(key) ?? {};
    return [{...frequency,id:item.id,label:item.label,enabled:item.enabled,createdAt:item.createdAt,lastUsedAt:item.lastUsedAt,
      managed:item.managed,source:item.source,connector_name:item.connector_name,connection_id:item.connection_id,
      ...(state ? {managed_state:state} : {}),
      url:!item.managed && item.token ? `${engine.config.publicUrl}/api/push/${item.token}` : '',
    }];
  }))).flat();
}

// 身份只来自 SW 的公开契约，未知字段与不完整身份都不能降级为放行。
export function managedPushIdentity(view: ConnectorAuthorization | undefined) {
  const identity = view?.push_identity;
  if (!identity || !['feishu','email'].includes(identity.platform) || !identity.connection_id || identity.connection_id !== view?.connection_id) return undefined;
  if (identity.app_id !== view?.app_id) return undefined;
  if (Object.keys(identity).some(key => !['platform','connection_id','app_id'].includes(key))) return undefined;
  if (Object.values(identity).some(value => typeof value !== 'string' || !value)) return undefined;
  return identity;
}
export function matchesPushIdentity(identity: NonNullable<ConnectorAuthorization['push_identity']>, event: {platform:string;connection_id?:string;app_id?:string}) {
  return ['platform','connection_id','app_id'].every(key => event[key as keyof typeof event] === identity[key as keyof typeof identity]);
}


// Bound list reads independently: a stalled upstream must not hide ordinary URLs.
async function pushRequest<T>(work: (signal: AbortSignal) => Promise<T>, timeout: number, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    combined.throwIfAborted();
    return await Promise.race([
      work(combined),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('推送频率读取超时，请稍后重试')); }, timeout); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function readPushSettings(engine: Engine, owner: string, connector: string, connectionId: string, signal?: AbortSignal): Promise<{push_settings?: ConnectorPushSettings; push_settings_error?: string}> {
  try {
    const view = await pushRequest(s => engine.blade.client(owner).connectors.pushSettings(connector, {signal:s}), 1500, signal);
    if (!view.available) return {};
    if (view.connection_id !== connectionId) return {push_settings_error:'连接已变化，请刷新后重试'};
    return {push_settings:view};
  } catch {
    return {push_settings_error:'暂时无法读取推送频率，请稍后重试'};
  }
}

export async function setPushFrequency(engine: Engine, owner: string, input: {connector:string;connectionId?:string;item?:string;value?:string;ack_reaction?:boolean}, signal?: AbortSignal) {
  const endpoint = engine.store.pushTokens(owner).find(t => t.managed && t.connector_name === input.connector);
  if (!endpoint?.connection_id) throw new PushFrequencyUnavailable('当前无法设置此连接的推送频率，请先在连接器中接入助手消息');
  if (input.connectionId && input.connectionId !== endpoint.connection_id) throw new Error('连接已变化，请刷新后重新选择推送频率');
  const current = await readPushSettings(engine, owner, input.connector, endpoint.connection_id, signal);
  if (!current.push_settings) {
    if (current.push_settings_error) throw new Error(current.push_settings_error);
    throw new PushFrequencyUnavailable('当前环境未提供此连接的推送频率设置');
  }
  // Capability absence is authoritative even when a retained binding cannot refresh authorization.
  const authorization = await currentManagedAuthorization(engine, owner, input.connector);
  if (!authorization) throw new Error('连接状态尚未确认，请刷新连接器后重试');
  if (managedPushState(authorization,endpoint.connection_id,endpoint.bound) === 'disconnected') throw new PushFrequencyUnavailable('当前连接尚未接入助手消息，无法设置推送频率');
  const changes:Record<string,string|boolean>={};
  if(input.item!==undefined || input.value!==undefined) {
    const item=current.push_settings.items.find(i=>i.id===input.item);
    if(!input.value || !item?.options.some(o=>o.value===input.value)) throw new Error('推送频率设置无效，请从当前可选项中重新选择');
    if(item.value!==input.value) changes[item.id]=input.value;
  }
  if(input.ack_reaction!==undefined) {
    if(input.connector!=='connector.builtin.feishu' || typeof current.push_settings.ack_reaction!=='boolean') throw new Error('此连接未提供机器人先回表情设置');
    if(current.push_settings.ack_reaction!==input.ack_reaction) changes.ack_reaction=input.ack_reaction;
  }
  if(input.item===undefined && input.ack_reaction===undefined) throw new Error('请选择要修改的推送设置');
  signal?.throwIfAborted();
  let settings = current.push_settings;
  if (Object.keys(changes).length) {
    let updated: ConnectorPushSettingsResult;
    try { updated = await pushRequest(s => engine.blade.client(owner).connectors.setPushSettings(input.connector, changes, {signal:s,expectedConnectionId:endpoint.connection_id}), 10000, signal); }
    catch { throw new Error('修改结果尚未确认，请先查看当前推送频率，不要自动重复修改'); }
    if (!updated.available) throw new PushFrequencyUnavailable('当前环境未提供此连接的推送频率设置');
    settings = updated;
  }
  if (settings.connection_id !== endpoint.connection_id) throw new Error('连接已变化，请刷新后核对推送频率');
  engine.store.event(owner,'push');
  return {push_settings:settings, managed_state:managedPushState(authorization,endpoint.connection_id,endpoint.bound), notice:input.item===undefined ? '已保存机器人先回表情偏好；ack_reaction_available=false 表示机器人当前不具备添加表情的能力，不能承诺已发送表情。通过 send_user_message 告知用户。' : input.value==='realtime' ? '实时档说明“收到即推送”，不报告汇总截止时间；已暂停或未接入时说明实际状态。通过 send_user_message 告知用户。' : '请用“预计下一次汇总时间”说明窗口截止时间；已暂停或时间已过时说明实际状态，不承诺送达。通过 send_user_message 告知用户。'};
}

export type OfficeAuthorization =
  | { state: 'verified'; view: ConnectorAuthorization }
  | { state: 'disconnected' }
  | { state: 'unverified' };

export async function currentFeishuOffice(engine: Engine, owner: string): Promise<OfficeAuthorization> {
  const view = await currentManagedAuthorization(engine, owner, 'connector.builtin.feishu');
  if (!view) return { state: 'unverified' };
  if (view.phase === 'disconnected' && !view.connection_id && (!view.error || view.error.code === 'CONNECTION_NOT_FOUND')) return { state: 'disconnected' };
  if (view.error) return { state: 'unverified' };
  if (view.enabled === false || view.connected === false) return { state: 'disconnected' };
  return view.connection_id && view.phase !== 'disconnected'
    ? { state: 'verified', view } : { state: 'unverified' };
}
