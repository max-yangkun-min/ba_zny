import { AccountConnectorRules } from "./AccountConnectorRules"
import { ConfigConnection } from "./ConfigConnection"
import type { AccountConnector, BladeClient } from "@blade-hq/agent-client"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useEffect, useRef, useState } from "react"

export function BrowserConnectionDialog({ client, name, label = "业务账号", connector, onClose }: {
  client: BladeClient
  name: string
  label?: string
  connector?: AccountConnector
  onClose: () => void
}) {
  const [connection, setConnection] = useState(connector?.connection)
  const [editing, setEditing] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null)
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const status = connection?.status ?? "disconnected"
  const showLogin = status !== "connected" || editing
  const url = new URL(client.connectors.browserAuthorizationUrl(name), window.location.href)
  const origin = url.origin
  useEffect(() => {
    if (!showLogin || !frame) return
    return client.connectors.bindBrowserAuthorizationFrame(frame, name)
  }, [client, name, showLogin, frame])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin === origin && event.source === frame?.contentWindow && event.data?.type === "blade:connector-auth-close") onClose()
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [origin, onClose, frame])
  const login = <div className="space-y-3"><p className="text-xs opacity-70">在下方页面完成登录或扫码，然后确认登录。需要退出时可返回连接器。</p><iframe ref={setFrame} title={`${label}登录页面`} className="h-[min(560px,60dvh)] w-full border-0" /></div>
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent aria-describedby={undefined} className="max-h-[90dvh] overflow-y-auto sm:max-w-[800px]">
    <DialogTitle className="sr-only">连接 {label}</DialogTitle>
    <ConfigConnection editDescription="重新登录业务账号" detail={{ title: label, rules: <AccountConnectorRules client={client} name={name} refresh={refresh} /> }} status={status} account={connection?.account_label} verifiedAt={connection?.verified_at} onEdit={() => setEditing(true)} connection={login}
      onDisconnect={async () => { const view = await client.connectors.disconnect(name); if (alive.current) { setConnection(view.connection); setEditing(false); setRefresh(value => value + 1) } }}
      onVerify={async () => { const view = await client.connectors.verify(name); if (alive.current) { setConnection(view.connection); setRefresh(value => value + 1) } }} />
    {editing && status === "connected" && <Dialog open onOpenChange={open => { if (!open) setEditing(false) }}><DialogContent aria-describedby={undefined} className="max-h-[90dvh] overflow-y-auto sm:max-w-[800px]"><DialogTitle>更换账号</DialogTitle><p>完成登录并验证后替换当前账号，使用规则保留。</p>{login}</DialogContent></Dialog>}
    <button type="button" className="min-h-10 rounded-lg border px-4 text-sm" onClick={onClose}>返回连接器</button>
  </DialogContent></Dialog>
}
