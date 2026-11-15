import type { BladeClient } from "../blade-client"
import type { ConnectorArtifact, ConnectorAuthorization, ConnectorAuthorizationFailure } from "./connectors"

export interface FeishuBotReferenceScope { connection_id: string; app_id: string }
export interface FeishuBotConnection extends Omit<ConnectorAuthorization, "provider" | "connection_id" | "reference_scope"> {
  provider: "feishu"
  purpose: "bot"
  connection_id: string
  reference_scope: { connection_id: string; app_id?: string }
}
export type FeishuBotAuthorizationAction = "app" | "poll" | "cancel" | "check" | "finish" | "permissions" | "authorize"
export interface FeishuBotAuthorizationOptions { attempt_id?: string; capabilities?: string[] }
export interface FeishuBotArtifact extends ConnectorArtifact { reference_scope: FeishuBotReferenceScope }
export interface FeishuBotScopedRequest { reference_scope: FeishuBotReferenceScope }
export interface FeishuBotOperationResult<T> {
  ok: boolean
  outcome: "success" | "partial" | "unknown" | "failed"
  data?: T
  error?: ConnectorAuthorizationFailure
  warning?: ConnectorAuthorizationFailure
  reference_scope: FeishuBotReferenceScope
  trace_id: string
}
export interface FeishuBotReceipt<T = FeishuBotRawMessage> {
  operation_id: string
  status: "succeeded" | "unknown" | "rejected" | "retryable_rejected"
  message_id?: string
  chat_id?: string
  identity?: "bot"
  record_status?: "stored" | "failed" | "unavailable"
  record_reason?: string
  error?: ConnectorAuthorizationFailure
  result?: FeishuBotPlatformResult<T>
}
export interface FeishuBotPlatformResult<T> { code: number; msg?: string; data: T }
export interface FeishuBotRawMessage {
  message_id: string
  chat_id?: string
  msg_type?: string
  create_time?: string
  update_time?: string
  root_id?: string
  parent_id?: string
  upper_message_id?: string
  thread_id?: string
  body?: { content: string }
  sender?: { id: string; id_type: string; sender_type: string; tenant_key?: string }
  mentions?: Array<{ key: string; id: string; id_type: string; name: string; tenant_key?: string }>
  deleted?: boolean
  updated?: boolean
}
export interface FeishuBotMessagePage { items: FeishuBotRawMessage[]; has_more?: boolean; page_token?: string }
export interface FeishuBotHistoryRequest extends FeishuBotScopedRequest {
  identity?: "bot" | "user"
  chat_id: string
  chat_type: "p2p" | "group"
  page_token?: string
}
export interface FeishuBotMessageRequest extends Omit<FeishuBotHistoryRequest, "page_token"> { message_id: string }
export interface FeishuBotNames { senders: Record<string, string>; chats: Record<string, string> }
export interface FeishuBotResourceRequest extends FeishuBotScopedRequest {
  message_id: string
  file_key: string
  type: "image" | "file"
  chat_id?: string
  chat_type?: "p2p" | "group"
}
export interface FeishuMessageQuestion { id: string; options: Array<{ id: string; label: string }> }
export interface FeishuMarkdownOptions { question?: FeishuMessageQuestion; card_callback_enabled?: boolean }
export interface FeishuBotSendRequest extends FeishuBotScopedRequest, FeishuMarkdownOptions {
  chat_id?: string
  user_id?: string
  text: string
  idempotency_key: string
}
export interface FeishuBotReplyRequest extends FeishuBotScopedRequest, FeishuMarkdownOptions {
  message_id: string
  text: string
  idempotency_key: string
}
export interface FeishuBotUploadFileRequest extends FeishuBotScopedRequest {
  request_id: string
  data: { artifact_id: string; file_type: "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream"; duration?: number }
}
export interface FeishuBotCreateMessageRequest extends FeishuBotScopedRequest {
  request_id: string
  params: { receive_id_type: "open_id" | "chat_id" }
  data: { receive_id: string; msg_type: "text" | "post" | "image" | "file" | "audio" | "media" | "interactive" | "share_chat" | "share_user" | "sticker"; content: string }
}
export interface FeishuBotMember { member_id: string; member_id_type?: string; name?: string }
export interface FeishuBotReplyTypedMessageRequest extends FeishuBotScopedRequest {
  request_id: string
  params: { message_id: string }
  data: Pick<FeishuBotCreateMessageRequest["data"], "msg_type" | "content"> & { reply_in_thread?: boolean }
}
export type FeishuBotReceiptQuery = FeishuBotScopedRequest & (
  { operation_id: string; idempotency_key?: never; request_id?: never } |
  { operation_id?: never; idempotency_key: string; request_id?: never } |
  { operation_id?: never; idempotency_key?: never; request_id: string }
)
export interface FeishuBotUser { user_id?: string; open_id?: string; union_id?: string; name?: string; en_name?: string }
export type FeishuDocumentType = "doc" | "docx" | "sheet" | "bitable" | "file" | "slides" | "mindnote" | "wiki"
export interface FeishuDocumentMetadata {
  metas?: Array<{ doc_token: string; doc_type: string; title: string }>
  failed_list?: Array<{ token: string; code: number }>
  node?: { node_token: string; obj_token: string; obj_type: string; title: string }
}

export class FeishuBotsResource {
  constructor(private readonly client: BladeClient) {}

  private path(id: string): string { return `/api/feishu/bots/${encodeURIComponent(id)}` }

  private operation<T>(id: string, name: string, args: object, init?: RequestInit): Promise<FeishuBotOperationResult<T>> {
    return this.client.jsonFromInit(`${this.path(id)}/operations/${name}`, { ...init, method: "POST", body: JSON.stringify(args) })
  }

  list(init?: RequestInit): Promise<{ items: FeishuBotConnection[] }> {
    return this.client.jsonFromInit("/api/feishu/bots", { ...init, method: "GET" })
  }

  create(requestId: string, init?: RequestInit): Promise<FeishuBotConnection> {
    return this.client.jsonFromInit("/api/feishu/bots", { ...init, method: "POST", body: JSON.stringify({ request_id: requestId }) })
  }

  get(id: string, init?: RequestInit): Promise<FeishuBotConnection> {
    return this.client.jsonFromInit(this.path(id), { ...init, method: "GET" })
  }

  authorize(id: string, action: FeishuBotAuthorizationAction, options: FeishuBotAuthorizationOptions = {}, init?: RequestInit): Promise<FeishuBotConnection> {
    return this.client.jsonFromInit(`${this.path(id)}/actions`, { ...init, method: "POST", body: JSON.stringify({ ...options, action }) })
  }

  bind(id: string, pushUrl: string, init?: RequestInit): Promise<FeishuBotConnection> {
    return this.client.jsonFromInit(`${this.path(id)}/subscription`, { ...init, method: "POST", body: JSON.stringify({ push_url: pushUrl }) })
  }

  pause(id: string, init?: RequestInit): Promise<FeishuBotConnection> { return this.subscription(id, false, init) }
  resume(id: string, init?: RequestInit): Promise<FeishuBotConnection> { return this.subscription(id, true, init) }

  private subscription(id: string, enabled: boolean, init?: RequestInit): Promise<FeishuBotConnection> {
    return this.client.jsonFromInit(`${this.path(id)}/subscription`, { ...init, method: "PATCH", body: JSON.stringify({ enabled }) })
  }

  disconnect(id: string, init?: RequestInit): Promise<{ disconnected: boolean }> {
    return this.client.jsonFromInit(`${this.path(id)}/disconnect`, { ...init, method: "POST", body: "{}" })
  }

  getMessage(id: string, request: FeishuBotMessageRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>> {
    return this.operation(id, "messages_get", { ...request, identity: request.identity ?? "bot" }, init)
  }

  getHistory(id: string, request: FeishuBotHistoryRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>> {
    return this.operation(id, "messages_list", { ...request, identity: request.identity ?? "bot" }, init)
  }

  getForwardedMessages(id: string, request: FeishuBotMessageRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuBotMessagePage>>> {
    return this.getMessage(id, request, init)
  }

  getUserInfo(id: string, request: FeishuBotScopedRequest & { user_id: string }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ user: FeishuBotUser }>>> {
    return this.operation(id, "users_get", request, init)
  }

  resolveNames(id: string, request: FeishuBotScopedRequest & { message_ids: string[]; chat_ids: string[] }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotNames>> {
    return this.operation(id, "message_names", request, init)
  }

  downloadResource(id: string, request: FeishuBotResourceRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotArtifact>> {
    return this.operation(id, "message_resource_download", { ...request, identity: "bot" }, init)
  }

  sendMessage(id: string, request: FeishuBotSendRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt>> {
    return this.operation(id, "message_send", request, init)
  }

  replyMessage(id: string, request: FeishuBotReplyRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt>> {
    return this.operation(id, "message_reply", request, init)
  }

  getReceipt<T = FeishuBotRawMessage>(id: string, request: FeishuBotReceiptQuery, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt<T>>> {
    return this.operation(id, "operations_get", request, init)
  }

  getDocumentMetadata(id: string, request: FeishuBotScopedRequest & { type: FeishuDocumentType; token: string }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<FeishuDocumentMetadata>>> {
    return this.operation(id, "document_metadata", request, init)
  }

  getDocument(id: string, request: FeishuBotScopedRequest & { document_id: string }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ document: { document_id: string; title: string; revision_id?: number } }>>> {
    return this.operation(id, "docs_documents_get", { reference_scope: request.reference_scope, params: { document_id: request.document_id } }, init)
  }

  getChatInfo(id: string, request: FeishuBotScopedRequest & { chat_id: string }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ chat_id?: string; name?: string; description?: string }>>> {
    return this.operation(id, "im_chats_get", { reference_scope: request.reference_scope, params: { chat_id: request.chat_id } }, init)
  }

  listChatMembers(id: string, request: FeishuBotScopedRequest & { chat_id: string; page_token?: string; page_size?: number }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ items: FeishuBotMember[]; has_more?: boolean; page_token?: string }>>> {
    const { reference_scope, ...params } = request
    return this.operation(id, "im_chat_members_get", { reference_scope, params: { ...params, member_id_type: "open_id" } }, init)
  }

  listChatBots(id: string, request: FeishuBotScopedRequest & { chat_id: string }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotPlatformResult<{ items?: Array<{ app_id: string; name?: string }> }>>> {
    return this.operation(id, "im_chat_members_bots", { reference_scope: request.reference_scope, params: { chat_id: request.chat_id } }, init)
  }

  uploadFile(id: string, request: FeishuBotUploadFileRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt<{ file_key: string }>>> {
    return this.operation(id, "im_files_upload", request, init)
  }

  uploadImage(id: string, request: FeishuBotScopedRequest & { request_id: string; data: { artifact_id: string; image_type: "message" } }, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt<{ image_key: string }>>> {
    return this.operation(id, "im_images_upload", request, init)
  }

  createMessage(id: string, request: FeishuBotCreateMessageRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt>> {
    return this.operation(id, "im_messages_create", request, init)
  }

  replyTypedMessage(id: string, request: FeishuBotReplyTypedMessageRequest, init?: RequestInit): Promise<FeishuBotOperationResult<FeishuBotReceipt>> {
    return this.operation(id, "im_messages_reply", request, init)
  }

  uploadArtifact(id: string, file: Blob, filename: string, requestId: string, init?: RequestInit): Promise<FeishuBotArtifact> {
    const body = new FormData()
    body.set("file", file, filename)
    body.set("request_id", requestId)
    return this.client.jsonFromInit(`${this.path(id)}/files`, { ...init, method: "POST", body })
  }

  downloadArtifact(id: string, artifactId: string, init?: RequestInit): Promise<Response> {
    return this.client.responseFromInit(`${this.path(id)}/files/${encodeURIComponent(artifactId)}`, { ...init, method: "GET" })
  }
}
