import { BladeClient, type FileEntry } from "@blade-hq/agent-client"
import { BladeProvider, ChatView, type BladeHost } from "@blade-hq/agent-react"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useState } from "react"
import { useParams } from "wouter"

export function AnonymousSessionPage() {
  const { sessionId = "" } = useParams<{ sessionId: string }>()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId)) {
    return <p className="p-6 text-sm text-destructive">会话链接无效，请检查链接是否完整。</p>
  }
  return <AnonymousSessionChat key={sessionId} sessionId={sessionId} />
}

function AnonymousSessionChat({ sessionId }: { sessionId: string }) {
  const client = useMemo(() => new BladeClient({ baseUrl: "", anonymousSessionId: sessionId }), [sessionId])
  const [copied, setCopied] = useState(false)
  const [showFiles, setShowFiles] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [dir, setDir] = useState("")
  const [error, setError] = useState<string | null>(null)
  const files = useQuery({ queryKey: ["anonymous-files", sessionId, dir], queryFn: () => client.sessions.listDir(sessionId, dir), enabled: showFiles })
  const host = useMemo<BladeHost>(() => ({
    openWorkspaceFile: ({ path }) => client.sessions.downloadFile(sessionId, path),
  }), [client, sessionId])
  useEffect(() => () => { client.hub.disposeAll(); client.hub.disconnect() }, [client])
  return (
    <BladeProvider client={client} host={host}>
      <main className="flex h-dvh flex-col bg-background text-foreground">
        <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1"><h1 className="text-sm font-medium">匿名对话</h1><p className="text-xs text-muted-foreground">不进入历史列表，请及时下载产物并保存链接。拥有链接的人可以继续聊天；满额时最早的已停止对话会被自动清理。</p></div>
          <label className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-sm">
            {uploading ? "正在上传…" : "上传文件"}
            <input type="file" multiple className="sr-only" disabled={uploading} onChange={async (event) => {
              const selected = Array.from(event.target.files ?? [])
              event.target.value = ""
              if (!selected.length) return
              setUploading(true)
              setError(null)
              try {
                const result = await client.sessions.uploadFiles(sessionId, dir, selected)
                if (result.failed.length) setError(`上传失败：${result.failed.join("、")}`)
                setShowFiles(true)
                await files.refetch()
              } catch (cause) { setError(cause instanceof Error ? cause.message : "上传失败，请重试") }
              finally { setUploading(false) }
            }} />
          </label>
          <button type="button" className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={() => setShowFiles(!showFiles)}>文件</button>
          <button type="button" className="rounded-md border border-border px-3 py-1.5 text-sm" onClick={async () => {
            try { await navigator.clipboard.writeText(window.location.href); setCopied(true) }
            catch { setError("复制失败，请复制浏览器地址栏中的链接") }
          }}>{copied ? "已复制" : "复制链接"}</button>
        </header>
        {error && <p role="alert" className="px-4 py-2 text-sm text-destructive">{error}</p>}
        {showFiles && <section className="max-h-48 shrink-0 overflow-auto border-b border-border px-4 py-3">
          <div className="mb-2 flex items-center gap-3 text-sm"><span>{dir || "会话文件"}</span>{dir && <button type="button" onClick={() => setDir(dir.split("/").slice(0, -1).join("/"))}>返回上级</button>}<button type="button" onClick={() => void files.refetch()}>刷新</button></div>
          {files.isPending ? <p className="text-sm">正在加载…</p> : files.error ? <p role="alert" className="text-sm text-destructive">{files.error.message}</p> : files.data?.length ? files.data.map((entry: FileEntry) => <button key={entry.path} type="button" className="block max-w-full truncate py-1 text-sm underline" onClick={() => {
            if (entry.is_dir) setDir(entry.path)
            else void client.sessions.downloadFile(sessionId, entry.path).catch((cause) => setError(String(cause)))
          }}>{entry.is_dir ? "📁 " : ""}{entry.name}</button>) : <p className="text-sm text-muted-foreground">暂无文件</p>}
        </section>}
        <ChatView sessionId={sessionId} sessionPluginControls={() => null} classNames={{ root: "min-h-0 flex-1" }} />
      </main>
    </BladeProvider>
  )
}
