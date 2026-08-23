import { apiFetch } from "./client"

export interface PayloadSummary {
  id: string
  seq: number
  loop_name: string
  model: string
  message_count: number | null
  tools_count?: number | null
}
export interface PayloadMessage {
  role?: string
  name?: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: {
      name?: string
      arguments?: string
    }
  }>
  tool_call_id?: string
  [key: string]: unknown
}

export interface PayloadDetail extends PayloadSummary {
  request_body: {
    messages?: PayloadMessage[]
    [key: string]: unknown
  }
}

export function listPayloads(
  sessionId: string,
  options?: { includeCounts?: boolean },
): Promise<PayloadSummary[]> {
  const includeCounts = options?.includeCounts ?? true
  const query = includeCounts ? "" : "?include_counts=false"
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/payloads${query}`)
}

export function getPayload(sessionId: string, payloadId: string): Promise<PayloadDetail> {
  return apiFetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/payloads/${encodeURIComponent(payloadId)}`,
  )
}
