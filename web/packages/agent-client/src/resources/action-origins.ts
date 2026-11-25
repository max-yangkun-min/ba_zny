import type { BladeClient } from '../blade-client'

export interface ActionPlace {
  connector: string
  connection: string
  app?: string
  conversation: string
  thread?: string
  message?: string
  sender?: string
  conversation_type?: 'p2p' | 'group' | 'unknown'
  conversation_name?: string
  sender_name?: string
}
/** Immutable root trigger snapshot; material is a bounded display excerpt. */
export interface ActionOrigin {
  id: string
  kind: 'owner' | 'external'
  material?: string
  places?: ActionPlace[]
}

/** Backend-only provenance API. Sandbox credentials cannot attest owner input. */
export class ActionOriginsResource {
  constructor(private client: BladeClient) {}
  execution(sessionId: string, executionId: string, signal?: AbortSignal): Promise<ActionOrigin[]> {
    return this.client.jsonFromInit(`/api/action-origins/bind?session_id=${encodeURIComponent(sessionId)}&execution_id=${encodeURIComponent(executionId)}`, { signal })
  }
  bind(sessionId: string, requestId: string, originIds: string[], origins?: ActionOrigin[], signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit('/api/action-origins/bind', { method: 'POST', signal, body: JSON.stringify({ session_id: sessionId, request_id: requestId, origin_ids: originIds, ...(origins ? { origins } : {}) }) })
  }
}
