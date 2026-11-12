/** Execution-time read from an already authorized session MCP source. */
export interface ContextSource {
  source: string
  /** Frozen object/selection identity; never a fetched snapshot. */
  arguments?: Record<string, unknown>
}

/** Frozen application data belonging to one message. The server does not interpret business types. */
export interface ContextAttachment {
  id: string
  label: string
  content: string
  /** Explicitly remove or restore a named Context. Ordinary updates cannot revive a removed source. */
  action?: "remove" | "restore"
  /** Project plain text as a named session Context; the producer supplies full state. */
  update_format?: "snapshot" | "diff"
  data?: Record<string, unknown> | null
  files?: Array<{ name: string; session_id?: string; path?: string }>
}

/** Validate before persisting a reliable request. JSON cloning also rejects cycles. */
export function snapshotContextAttachments(value: ContextAttachment[]): ContextAttachment[] {
  const snapshot = JSON.parse(JSON.stringify(value)) as ContextAttachment[]
  if (!Array.isArray(snapshot) || snapshot.length > 20) throw new Error("每条消息最多提供 20 份资料")
  const ids = new Set<string>()
  const validText = (text: unknown, limit: number): text is string => typeof text === "string" && [...text].length > 0 && [...text].length <= limit
  for (const item of snapshot) {
    if (!item || !validText(item.id, 128) || !validText(item.label, 512) || (item.action !== "remove" && !validText(item.content, 64000)) || ids.has(item.id)) throw new Error("附加资料格式错误或 ID 重复")
    if (item.action != null && item.action !== "remove" && item.action !== "restore") throw new Error("资料操作无效")
    if (item.action === "restore" && item.update_format === undefined) throw new Error("恢复会话资料需要提供完整快照的更新格式")
    if (item.action === "remove" && (item.content !== "" || item.data != null || (item.files?.length ?? 0) > 0 || item.update_format !== undefined)) throw new Error("撤销资料不能同时提供正文、数据、文件或更新格式")
    ids.add(item.id)
    if (item.update_format !== undefined && item.update_format !== "snapshot" && item.update_format !== "diff") throw new Error("资料更新格式无效")
    if (item.data != null && (typeof item.data !== "object" || Array.isArray(item.data))) throw new Error("资料数据必须是 JSON 对象")
    if (item.files != null && (!Array.isArray(item.files) || item.files.length > 20)) throw new Error("资料文件格式错误")
    for (const file of item.files ?? []) {
      if (!validText(file.name, 512)) throw new Error("资料文件名格式错误")
      if (file.session_id == null && file.path == null) continue
      if (!validText(file.session_id, 128) || !validText(file.path, 2048) || /[\\:]/.test(file.path) || file.path.replace(/^\//, "").split("/").some(part => !part || part === "." || part === "..")) throw new Error("资料文件必须使用有效的会话文件路径")
    }
  }
  if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 256 * 1024) throw new Error("消息附加资料不能超过 256 KiB")
  return snapshot
}

/** Server-owned snapshots travel unchanged through stream and history projections. */
export function normalizeContextAttachments(value: unknown): ContextAttachment[] {
  return Array.isArray(value) ? value as ContextAttachment[] : []
}
