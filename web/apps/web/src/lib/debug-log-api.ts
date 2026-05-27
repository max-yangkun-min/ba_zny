import { apiFetch, apiFetchResponse } from "@blade-hq/agent-kit/react"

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
  model: string
  started_at: string
  duration_ms?: number | null
  message_count: number
  tools_count: number
  finish_reason?: string | null
  annotation_count: number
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
  error?: string | null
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

export async function exportPayloads(sessionId: string): Promise<Blob> {
  const response = await apiFetchResponse(`/api/sessions/${sessionId}/payloads/export`)
  return response.blob()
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
