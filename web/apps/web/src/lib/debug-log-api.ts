import { apiFetch } from "@/agent"

export interface PayloadAnnotation {
  id: string
  payload_id: string
  session_id: string
  message_index?: number | null
  anchor_text: string
  anchor_offset?: number | null
  anchor_length?: number | null
  comment: string
  created_at: string
  updated_at: string
}

export interface SessionPayloadAnnotation {
  id: string
  payload_id: string
  payload_seq: number
  anchor_text: string
  comment: string
  created_at: string
}

export interface PayloadSummary {
  id: string
  seq: number
  loop_name: string
  model: string
  request_url?: string | null
  started_at: string
  duration_ms?: number | null
  message_count: number | null
  tools_count: number | null
  finish_reason?: string | null
  annotation_count: number
  error?: string | null
  dialect?: string | null
  repair_count?: number
}

/** 方言决策与历史自愈的留痕：只看请求体看不出"为什么是这个请求体"。 */
export interface PayloadDecisionTrace {
  dialect?: string
  matched_by?: string
  evidence?: string
  overrides?: string[]
  thinking_request_format?: string
  max_tokens_field?: string
  supports_tool_choice?: boolean
  requires_reasoning_replay?: boolean
  replay_assistant_reasoning_content?: boolean
  replay_reasoning_details?: boolean
  supports_image_input?: boolean
  reasoning_level?: string
  enable_thinking?: boolean
  repairs?: Array<{ kind: string; detail: string }>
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
  chat_run_id?: string | null
  decision_trace?: PayloadDecisionTrace | null
  request_body: {
    messages?: PayloadMessage[]
    tools?: unknown[]
    [key: string]: unknown
  }
  response_summary?: {
    finish_reason?: string | null
    usage?: unknown
    content_len?: number
    [key: string]: unknown
  } | null
  annotations: PayloadAnnotation[]
  finished_at?: string | null
}

export interface CreatePayloadAnnotationRequest {
  anchor_text: string
  comment: string
}

export function listPayloads(sessionId: string, init?: RequestInit): Promise<PayloadSummary[]> {
  return apiFetch(`/api/sessions/${sessionId}/payloads`, init)
}

export function getPayload(
  sessionId: string,
  payloadId: string,
  init?: RequestInit,
): Promise<PayloadDetail> {
  return apiFetch(`/api/sessions/${sessionId}/payloads/${payloadId}`, init)
}

export function listAnnotations(
  sessionId: string,
  init?: RequestInit,
): Promise<SessionPayloadAnnotation[]> {
  return apiFetch(`/api/sessions/${sessionId}/annotations`, init)
}

export function listPayloadAnnotations(payloadId: string): Promise<PayloadAnnotation[]> {
  return apiFetch(`/api/payloads/${payloadId}/annotations`)
}

export function createPayloadAnnotation(
  payloadId: string,
  request: CreatePayloadAnnotationRequest,
): Promise<PayloadAnnotation> {
  return apiFetch(`/api/payloads/${payloadId}/annotations`, {
    method: "POST",
    body: JSON.stringify(request),
  })
}

export function updatePayloadAnnotation(
  payloadId: string,
  annotationId: string,
  comment: string,
): Promise<PayloadAnnotation> {
  return apiFetch(`/api/payloads/${payloadId}/annotations/${annotationId}`, {
    method: "PATCH",
    body: JSON.stringify({ comment }),
  })
}

export function deletePayloadAnnotation(
  payloadId: string,
  annotationId: string,
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/payloads/${payloadId}/annotations/${annotationId}`, {
    method: "DELETE",
  })
}
