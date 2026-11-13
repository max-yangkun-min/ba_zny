import { useEffect, useRef, useState } from "react"
import type { ContextAttachment } from "@blade-hq/agent-client"
import { useOptionalBladeClient } from "../context"
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog"
import { dispatchPreview } from "./lib/preview-dispatch"

export function ContextAttachmentPills({ attachments }: { attachments?: ContextAttachment[] }) {
  const client = useOptionalBladeClient()
  const download = useRef<AbortController | null>(null)
  useEffect(() => () => download.current?.abort(), [])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ name: string; url: string; mode: "markdown" | "text" | "default" } | null>(null)
  const [loading, setLoading] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState<string | null>(null)
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url) }, [preview])
  const visibleAttachments = attachments?.filter(item => item.action !== "remove") ?? []
  const selected = visibleAttachments.find(item => item.id === selectedId)
  if (!visibleAttachments.length) return null
  const openFile = async (file: NonNullable<ContextAttachment["files"]>[number]) => {
    if (!client || !file.session_id || !file.path) { setUnavailable(file.name); return }
    const controller = new AbortController()
    download.current?.abort()
    download.current = controller
    setLoading(file.name)
    setUnavailable(null)
    try {
      const response = await client.fetch("GET", `/api/sessions/${encodeURIComponent(file.session_id)}/files/${encodeURIComponent(file.path)}`, { signal: controller.signal })
      const blob = await response.blob()
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob)
      const kind = dispatchPreview(file.name, url).kind
      setPreview({ name: file.name, url, mode: kind === "text" ? (file.name.endsWith(".md") ? "markdown" : "text") : "default" })
    } catch { if (!controller.signal.aborted) setUnavailable(file.name) }
    finally { if (!controller.signal.aborted) setLoading(null) }
  }
  return <>
    <div className="flex max-w-full flex-wrap justify-end gap-1.5" aria-label="附加资料">
      {visibleAttachments.map(item => <button type="button" key={item.id} onClick={() => { setSelectedId(selectedId === item.id ? null : item.id); setUnavailable(null) }} aria-expanded={selected?.id === item.id} className="max-w-full truncate rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-foreground">{item.label}</button>)}
    </div>
    {selected && <div className="max-w-full rounded-xl border border-border bg-muted p-3 text-sm text-foreground">
      <div className="mb-2 font-medium">{selected.label}</div>
      <div className="whitespace-pre-wrap break-words">{selected.content}</div>
      {selected.files?.map((file, index) => <button key={index} type="button" disabled={loading != null || !file.path || !file.session_id} onClick={() => void openFile(file)} className="mt-2 block max-w-full truncate text-left underline">{file.name}{!file.path || !file.session_id ? ' · 文件不可用' : loading === file.name ? ' · 读取中' : ''}</button>)}
      {unavailable && <output className="mt-2 block text-xs text-muted-foreground">{unavailable} · 文件不可用</output>}
    </div>}
    {preview && <AttachmentPreviewDialog open onOpenChange={open => { if (!open) setPreview(null) }} filename={preview.name} url={preview.url} mode={preview.mode} />}
  </>
}
