import { useRef, useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useBladeClient } from "../context"
import { useAsyncValue } from "../chat/lib/use-async-value"

/** Shared permission decision for any session-file UI. The server checks again on submission. */
export function useTopicAssetSubmissionAccess(sessionId: string | null) {
  const client = useBladeClient()
  return useAsyncValue(sessionId, async (signal) => {
    if (!sessionId) return null
    const [session, groups] = await Promise.all([
      client.sessions.getSession(sessionId, { signal }),
      client.chatGroups.list(),
    ])
    if (session.runtime_type !== "sandbox" || !session.chat_group_id || session.viewer_role === "viewer") return null
    const group = groups.find((item) => item.id === session.chat_group_id)
    return group && (group.role === "owner" || group.role === "editor") ? group : null
  })
}

export interface TopicAssetSubmitDialogProps {
  sessionId: string
  topicId: string
  path: string
  onClose: () => void
  onSubmitted?: () => void
}

/** Copy an existing sandbox file into the topic; never move or rewrite the draft. */
export function TopicAssetSubmitDialog({ sessionId, topicId, path, onClose, onSubmitted }: TopicAssetSubmitDialogProps) {
  const client = useBladeClient()
  const [folder, setFolder] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [revision, setRevision] = useState(0)
  const assets = useAsyncValue(`${sessionId}:${topicId}:${revision}`, async () => {
    const [session, groups, result] = await Promise.all([
      client.sessions.getSession(sessionId), client.chatGroups.list(), client.chatGroups.listAssets(topicId),
    ])
    const role = groups.find((item) => item.id === topicId)?.role
    if (session.runtime_type !== "sandbox" || session.chat_group_id !== topicId || session.viewer_role === "viewer") throw new Error("这个会话不能提交到该主题")
    if (role !== "owner" && role !== "editor") throw new Error("你在这个主题没有提交权限")
    const folders = new Set<string>()
    for (const asset of result.items) {
      if (asset.is_dir) folders.add(asset.path)
      const parts = asset.path.split("/")
      for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join("/"))
    }
    return [...folders].sort((a, b) => a.localeCompare(b))
  })
  const submit = async () => {
    if (submitting.current || !assets.data) return
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      const name = path.split("/").at(-1) ?? path
      await client.chatGroups.submitSessionAsset({ session_id: sessionId, path, target_path: folder ? `${folder}/${name}` : name, message: message.trim() })
      onSubmitted?.()
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交失败，请重试")
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
    <DialogContent className="max-w-md">
      <DialogTitle>提交到资产</DialogTitle>
      <DialogDescription>将文件复制到主题供成员使用，工作区原文件会保留。同名资产会被替换。</DialogDescription>
      <form onSubmit={(event) => { event.preventDefault(); void submit() }} className="flex flex-col gap-4">
        <p className="break-all text-sm text-secondary-foreground">{path}</p>
        <label className="flex flex-col gap-1 text-sm">目标文件夹
          <select aria-label="目标文件夹" value={folder} onChange={(event) => setFolder(event.target.value)} disabled={busy || !assets.data} className="rounded-md border border-border bg-background p-2">
            <option value="">资产根目录</option>
            {assets.data?.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">说明（可选）
          <textarea aria-label="提交说明" value={message} onChange={(event) => setMessage(event.target.value)} maxLength={1000} disabled={busy} className="min-h-20 rounded-md border border-border bg-background p-2" />
        </label>
        {assets.error ? <div role="alert" className="text-sm text-muted-foreground">{assets.error instanceof Error ? assets.error.message : "资产加载失败"} <button type="button" onClick={() => setRevision((n) => n + 1)} className="underline">重试</button></div> : !assets.data ? <output className="text-sm text-muted-foreground">正在加载资产…</output> : null}
        {error ? <p role="alert" className="text-sm text-muted-foreground">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className="rounded-md border border-border px-3 py-2 text-sm">取消</button>
          <button type="submit" disabled={busy || !assets.data} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50">{busy ? "提交中…" : "提交"}</button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
