import type { BladeClient } from '../blade-client'
import type { ActionPlace } from './action-origins'

export interface ActionApproval {
  id: string
  owner: string
  digest: string
  revision: number
  state: 'pending' | 'approved' | 'executing' | 'succeeded' | 'failed' | 'uncertain' | 'rejected' | 'expired' | 'cancelled'
  created_at: number
  expires_at: number
  updated_at: number
  dispatch_id: string
  actor: string
  remote_started: boolean
  call: {
    owner: string; session: string; request: string; execution: string; tool_call: string; inner_call?: string
    adapter: string; source: string; tool: string; arguments: Record<string, unknown>; connection_stamp: string
    preview: { title: string; account: string; to?: string[]; to_labels?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string; details?: Record<string, unknown> }
    origin: { ids: string[]; bound: boolean; external: boolean; unresolved?: boolean; private: boolean; materials: string[]; places: ActionPlace[] }
  }
  result?: unknown
  error?: string
}
export interface ApprovalDecision {
  expected_revision: number
  payload_digest: string
  decision_request_id: string
  approve: boolean
}
/** Durable owner decisions. Runtime credentials may read their own rows but cannot decide. */
export class ApprovalsResource {
  constructor(private client: BladeClient) {}
  cancelExecution(session: string, execution: string): Promise<{ ok: boolean }> {
    return this.client.json('POST', '/api/action-approvals/cancel-execution', { session, execution })
  }
  list(sessionId?: string): Promise<ActionApproval[]> {
    return this.client.json('GET', `/api/action-approvals${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''}`)
  }
  get(id: string): Promise<ActionApproval> {
    return this.client.json('GET', `/api/action-approvals/${encodeURIComponent(id)}`)
  }
  decide(id: string, decision: ApprovalDecision): Promise<ActionApproval> {
    return this.client.json('POST', `/api/action-approvals/${encodeURIComponent(id)}/decision`, decision)
  }
}

/** Reconcile watched actions omitted from bounded history using their exact IDs.
 * Callers choose unfinished work; there is no client-global cache or authority. */
export async function reconcileApprovals(api: Pick<ApprovalsResource, 'list' | 'get'>, watched: readonly ActionApproval[], sessionId?: string): Promise<ActionApproval[]> {
  const rows = [...await api.list(sessionId)]
  const present = new Set(rows.map(row => row.id))
  for (const previous of watched) {
    if (present.has(previous.id) || sessionId && previous.call.session !== sessionId) continue
    const latest = await api.get(previous.id)
    if (sessionId && latest.call.session !== sessionId) continue
    rows.push(latest.revision >= previous.revision ? latest : previous)
    present.add(previous.id)
  }
  return rows
}
