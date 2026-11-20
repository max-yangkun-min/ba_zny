import { useBladeClient } from "@/agent"
import { BrowserMirror } from "@/components/browser/BrowserMirror"
import { BladeApiError } from "@blade-hq/agent-client"
import type { ConnectorConnectionView } from "@blade-hq/agent-client/internal"
import { SessionPluginConfigForm, type SessionPluginConfigDraft } from "@blade-hq/agent-react/internal"
import { CheckCircle2 } from "lucide-react"
import { Suspense, useEffect, useRef, useState } from "react"
import { useLocation, useParams } from "wouter"

export function ConnectorAuthorizationPage() {
  const { name = "" } = useParams<{ name: string }>()
  const client = useBladeClient()
  const [, navigate] = useLocation()
  const embedded = window.parent !== window && new URLSearchParams(window.location.search).get("embedded") === "1"
  const [login, setLogin] = useState<{ session_id: string; view: ConnectorConnectionView } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [connected, setConnected] = useState(false)
  const [remaining, setRemaining] = useState(5)
  const returnToConnectors = () => {
    if (embedded) window.parent.postMessage({ type: "blade:connector-auth-close" }, new URLSearchParams(window.location.search).get("parent_origin") || window.location.origin)
    else navigate("/connectors")
  }
  const returnAction = useRef(returnToConnectors)
  returnAction.current = returnToConnectors
  useEffect(() => {
    if (!connected) return
    const timer = window.setInterval(() => setRemaining((value) => Math.max(0, value - 1)), 1000)
    return () => window.clearInterval(timer)
  }, [connected])
  useEffect(() => { if (connected && remaining === 0) returnAction.current() }, [connected, remaining])
  const browserControl = useRef<{ release: () => Promise<void>; resume: () => void } | null>(null)
  const started = useRef<Promise<{ session_id: string; view: ConnectorConnectionView }> | null>(null)
  useEffect(() => {
    let disposed = false
    started.current ??= client.connectors.startBrowserAuthorization(name, new URLSearchParams(window.location.search).get("session_id") ?? undefined)
    started.current.then((value) => {
      if (disposed) return
      setLogin(value)
      const url = new URL(window.location.href)
      url.searchParams.set("session_id", value.session_id)
      window.history.replaceState(null, "", url)
    }).catch((error) => { if (!disposed) setFailure(error instanceof Error ? error.message : "登录页面未能打开") })
    return () => { disposed = true }
  }, [client, name])

  return <main className="flex h-dvh min-h-0 flex-col gap-3 p-4">
    {!embedded ? <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-lg font-medium">连接{login?.view.display_name || "业务账号"}</h1>
      <button type="button" onClick={returnToConnectors} className="rounded-lg border border-border bg-background px-3 py-2 text-sm hover:bg-accent">返回连接器</button>
    </div> : null}
    {!connected ? <p className="text-sm text-muted-foreground">在下方的业务系统页面完成登录或扫码，然后点击「我已完成登录」。验证码由你亲自完成，无需复制登录信息。页面卡住时，可点击「返回连接器」退出。</p> : null}
    {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
    {connected ? <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
      <CheckCircle2 size={40} className="text-emerald-500" aria-hidden="true" />
      <h2 className="text-lg font-medium">连接成功</h2>
      <output className="text-sm text-muted-foreground">{remaining} 秒后{embedded ? "自动关闭此窗口" : "返回连接器"}，即可在对话中使用。</output>
      <button type="button" onClick={returnToConnectors} className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground">立即返回</button>
    </div> : null}
    {login ? <>
      {!connected ? <div className="min-h-[360px] flex-1 overflow-hidden rounded-lg border"><BrowserMirror sessionId={login.session_id} initialManual onControlReady={(control) => { browserControl.current = control }} /></div> : null}
      {!connected ? <Suspense fallback={<output>正在读取连接表单…</output>}><SessionPluginConfigForm config={{ ...login.view.config, schema: login.view.config.schema ?? { type: "object", properties: {} } }} submitting={busy} errors={[]} failure={null} submitLabel="我已完成登录" submittingLabel="正在验证…" onCancel={returnToConnectors} onSubmit={async (draft: SessionPluginConfigDraft) => {
        setBusy(true); setFailure(null)
        try {
          await browserControl.current?.release()
          const result = await client.connectors.connect(name, { expected_revision: login.view.config.revision, set: draft.set, remove: draft.remove, session_id: login.session_id })
          setLogin({ ...login, view: result })
          if (result.connection.status === "connected") setConnected(true)
          else { browserControl.current?.resume(); setFailure("尚未确认登录成功，请完成登录后再验证") }
        } catch (error) {
          const rejected = error instanceof BladeApiError && error.status >= 400 && error.status < 500
          let message = error instanceof Error ? error.message : "尚未确认登录成功，请完成登录后再验证"
          try {
            const view = await client.connectors.read(name)
            setLogin({ ...login, view })
            // A GET can describe an old or concurrent connection. Only the
            // successful PUT response proves this submission completed.
            if (!rejected && view.connection.status === "connected") message = "本次提交结果未确认，请先返回连接器列表核对当前账号，再决定是否重试"
          } catch { /* Keep user input for retry. */ }
          browserControl.current?.resume()
          setFailure(message)
        } finally { setBusy(false) }
      }} /></Suspense> : null}
    </> : !failure ? <p className="text-sm">正在准备登录页面…</p> : null}
  </main>
}
