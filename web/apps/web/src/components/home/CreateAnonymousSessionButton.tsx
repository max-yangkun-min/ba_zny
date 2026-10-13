import { sessionsApi } from "@/agent"
import { BladeApiError } from "@blade-hq/agent-client"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useState } from "react"

/** Desktop and mobile share authenticated creation and creator-only management. */
export function CreateAnonymousSessionButton() {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [managing, setManaging] = useState(false)
  const [sessions, setSessions] = useState<Awaited<ReturnType<typeof sessionsApi.listAnonymousSessions>>>([])
  const [deleting, setDeleting] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  async function manage() {
    setLoading(true)
    try {
      setSessions(await sessionsApi.listAnonymousSessions())
      setManaging(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载失败，请重试")
    } finally {
      setLoading(false)
    }
  }

  async function create() {
    setLoading(true)
    setError(null)
    try {
      const { session_id } = await sessionsApi.createSessionWithRequest({ anonymous: true })
      window.location.assign(`/anonymous/${session_id}`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "创建失败，请重试")
      if (cause instanceof BladeApiError && cause.status === 409) await manage()
      setLoading(false)
    }
  }

  return (
    <div className="text-center">
      <button type="button" disabled={loading} className="rounded-md border border-border px-3 py-2 text-sm text-muted-foreground hover:bg-accent disabled:opacity-50" onClick={() => void create()}>
        {loading ? "正在处理…" : "新建匿名会话"}
      </button>
      <button type="button" disabled={loading} className="ml-3 text-sm text-muted-foreground underline disabled:opacity-50" onClick={() => { setError(null); void manage() }}>管理匿名会话</button>
      {!managing && error && <p className="mt-2 text-sm text-destructive">{error}</p>}
      <Dialog open={managing} onOpenChange={(open) => { if (!deleting) { setManaging(open); setConfirmDelete(null) } }}>
        <DialogContent className="max-w-lg">
          <DialogTitle>管理匿名会话</DialogTitle>
          <DialogDescription>每个账号最多保留 6 个。删除后，对话和文件将永久移除，原链接也将失效。</DialogDescription>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="max-h-80 space-y-3 overflow-y-auto">
            {sessions.length === 0 && <p className="text-sm text-muted-foreground">还没有匿名会话</p>}
            {sessions.map((session) => (
              <div key={session.id} className="rounded-md border border-border p-3 text-left">
                <a className="block truncate text-sm underline" href={`/anonymous/${session.id}`} target="_blank" rel="noreferrer">{session.intent || "匿名会话"}</a>
                <p className="mt-1 text-xs text-muted-foreground">{new Date(session.created_at).toLocaleString()}</p>
                <div className="mt-2 flex items-center justify-end gap-3 text-sm">
                  {confirmDelete === session.id ? <>
                    <span className="text-destructive">确定永久删除？</span>
                    <button type="button" disabled={!!deleting} onClick={() => setConfirmDelete(null)}>取消</button>
                    <button type="button" disabled={!!deleting} className="text-destructive disabled:opacity-50" onClick={async () => {
                      setDeleting(session.id)
                      setError(null)
                      try {
                        await sessionsApi.deleteAnonymousSession(session.id)
                        setSessions(await sessionsApi.listAnonymousSessions())
                        setConfirmDelete(null)
                      } catch (cause) {
                        setError(cause instanceof Error ? cause.message : "删除失败，请重试")
                      } finally { setDeleting(null) }
                    }}>{deleting === session.id ? "正在删除…" : "删除"}</button>
                  </> : <button type="button" disabled={!!deleting} className="text-destructive" onClick={() => setConfirmDelete(session.id)}>删除</button>}
                </div>
              </div>
            ))}
          </div>
          <button type="button" disabled={loading || !!deleting || sessions.length >= 6} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50" onClick={() => void create()}>新建匿名会话</button>
        </DialogContent>
      </Dialog>
    </div>
  )
}
