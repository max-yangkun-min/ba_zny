import { AccountConnectorRules } from "./AccountConnectorRules"
import type { BladeClient } from "@blade-hq/agent-client"
import { X } from "lucide-react"
import { useEffect, useRef } from "react"

export function BrowserConnectionDialog({ client, name, label = "业务账号", onClose }: {
  client: BladeClient
  name: string
  label?: string
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const url = new URL(client.connectors.browserAuthorizationUrl(name), window.location.href)
  url.searchParams.set("embedded", "1")
  const origin = url.origin
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  useEffect(() => {
    if (!frame.current) return
    return client.connectors.bindBrowserAuthorizationFrame(frame.current, name)
  }, [client, name])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === origin && event.source === frame.current?.contentWindow && event.data?.type === "blade:connector-auth-close") onClose()
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [origin, onClose])
  return <dialog ref={dialog} aria-label={`连接 ${label}`} onCancel={(event) => { event.preventDefault(); onClose() }} className="fixed inset-0 m-auto h-[min(820px,90dvh)] max-h-none w-[min(960px,calc(100%_-_32px))] max-w-none overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-0 text-[hsl(var(--foreground))] shadow-xl backdrop:bg-black/45">
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-3">
        <h2 className="text-sm font-medium">连接 {label}</h2>
        <button type="button" className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-medium hover:bg-[hsl(var(--accent))]" onClick={onClose}><X size={14} aria-hidden="true" />返回连接器</button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <iframe ref={frame} title={`${label}登录页面`} className="h-[min(560px,60dvh)] w-full border-0" />
        <div className="px-4"><AccountConnectorRules client={client} name={name} /></div>
      </div>
    </div>
  </dialog>
}

