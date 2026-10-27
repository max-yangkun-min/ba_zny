import type { ConnectorAuthorization } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';

export const FEISHU_CONNECTOR = 'connector.builtin.feishu';
export type ManagedPushState = 'enabled'|'paused'|'not_bound'|'disconnected'|'unverified';

// One bounded read, no retry. Ordinary push addresses never use this dependency.
export async function currentManagedAuthorization(engine: Engine, owner: string): Promise<ConnectorAuthorization|undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      engine.blade.client(owner).connectors.authorization(FEISHU_CONNECTOR,{signal:controller.signal}),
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
  const view = tokens.some(token=>token.managed) ? await currentManagedAuthorization(engine,owner) : undefined;
  return tokens.flatMap(item=>{
    const state = item.connection_id ? managedPushState(view,item.connection_id,item.bound) : undefined;
    // Only authoritative absence/replacement cleans an explicitly owned token.
    // A timeout or failed permission check must never become credential deletion.
    if (item.connection_id && state==='disconnected') {
      engine.store.deleteManagedPushToken(owner,item.connection_id);
      return [];
    }
    return [{id:item.id,label:item.label,enabled:item.enabled,createdAt:item.createdAt,lastUsedAt:item.lastUsedAt,
      managed:item.managed,source:item.source,connector_name:item.connector_name,connection_id:item.connection_id,
      ...(state ? {managed_state:state} : {}),
      url:!item.managed && item.token ? `${engine.config.publicUrl}/api/push/${item.token}` : '',
    }];
  });
}
