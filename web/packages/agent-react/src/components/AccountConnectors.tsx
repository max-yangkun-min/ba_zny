import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import type { AccountConnector, BladeClient, ConnectorConnectionView } from "@blade-hq/agent-client/internal"
import { Check, Pencil, Plug, RefreshCw, Trash2 } from "lucide-react"
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { SessionPluginIcon } from "./SessionPluginIcon"
import { SessionPluginConfigForm } from "./lazy-session-plugin-config-form"
import { AccountConnectorRules } from "./AccountConnectorRules"
import { ConnectorConnection } from "./ConnectorConnection"
import { BrowserConnectionDialog } from "./BrowserConnectionDialog"
import { ConfigConnection } from "./ConfigConnection"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"

const actionInteractionClass = "inline-flex shrink-0 items-center justify-center border font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50"
const neutralActionClass = "border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
const actionBaseClass = `${actionInteractionClass} h-8 gap-1.5 rounded-lg text-xs ${neutralActionClass}`
const compactActionBaseClass = `${actionInteractionClass} h-6 gap-1 rounded-md px-2 text-[11px]`
const actionClass = `${actionBaseClass} px-3`
const iconActionClass = `${actionBaseClass} w-8 p-0`

/** 界面上不再列出的内置连接器。个人连接器和其余内置项仍显示。 */
const HIDDEN_BUILTIN_CONNECTORS = new Set([
  "connector.builtin.feishu",
  "connector.builtin.github",
  "connector.builtin.netease-mail",
  "connector.builtin.qq-mail",
])

async function failureMessage(error: unknown): Promise<string> {
  const response = (error as { response?: Response })?.response
  if (response) {
    try {
      const body = await response.json()
      if (typeof body.detail === "string") return body.detail
      if (typeof body.detail?.message === "string") return body.detail.message
    } catch { /* Use a stable message without response contents. */ }
  }
  return "操作未完成，请重试"
}

function DeviceDialog({ client, connector, onChanged, onClose }: {
  client: BladeClient; connector: AccountConnector; onChanged: () => Promise<unknown>; onClose: () => void
}) {
  const [rulesRefresh,setRulesRefresh]=useState(0)
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent aria-describedby={undefined} className="max-h-[85dvh] overflow-y-auto sm:max-w-[640px]">
    <DialogTitle className="sr-only">连接 {connector.display_name || connector.name}</DialogTitle>
    <ConnectorConnection detail={{ name: connector.name, title: connector.display_name || connector.name, icon: <SessionPluginIcon client={client} sessionId={null} plugin={connector} size={44} />, rules: <AccountConnectorRules client={client} name={connector.name} refresh={rulesRefresh} /> }} type={connector.authorization?.type === "managed" ? "managed" : "device"} read={() => client.connectors.authorization(connector.name)} act={(action, options) => client.connectors.authorize(connector.name, action, undefined, options)} plan={capabilities => client.connectors.authorizationPlan(connector.name, capabilities)} diagnostics={() => client.connectors.diagnostics(connector.name)} onChanged={async () => { await onChanged(); setRulesRefresh(value => value + 1) }} onDisable={() => client.connectors.disconnect(connector.name)} />
    <button type="button" className={actionClass} onClick={onClose}>返回连接器</button>
  </DialogContent></Dialog>
}

function ConnectionDialog({ client, connector, onConnected, onChanged, onClose }: {
  client: BladeClient
  connector: AccountConnector
  onConnected: () => Promise<void>
  onChanged: () => Promise<unknown>
  onClose: () => void
}) {
  const [view, setView] = useState<ConnectorConnectionView | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [editing, setEditing] = useState(false)
  const [rulesRefresh, setRulesRefresh] = useState(0)
  const connectionRequest = useRef<AbortController | null>(null)
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    const abort = new AbortController()
    client.connectors.read(connector.name, { signal: abort.signal }).then(value => { if (!abort.signal.aborted) setView(value) }).catch(async error => { const message = await failureMessage(error); if (!abort.signal.aborted) setFailure(message) })
    return () => { alive.current = false; abort.abort(); connectionRequest.current?.abort() }
  }, [client, connector.name])
  async function submit(draft: { set: Parameters<BladeClient["connectors"]["connect"]>[1]["set"]; remove: string[] }) {
    if (!view || submitting) return
    setSubmitting(true); setFailure(null)
    const request = new AbortController()
    connectionRequest.current = request
    try {
      const next = await client.connectors.connect(connector.name, { expected_revision: view.config.revision, ...draft }, { signal: request.signal })
      if (request.signal.aborted) return
      setView(next); setEditing(false); setRulesRefresh(value => value + 1)
      try { await onConnected() }
      catch { if (!request.signal.aborted) setFailure("已连接，但列表或对话状态未能刷新。请返回后重试刷新或启用。") }
    } catch (error) {
      if (request.signal.aborted) return
      setFailure(await failureMessage(error))
      try { const next = await client.connectors.read(connector.name); if (!request.signal.aborted) setView(next) } catch { /* Keep the form for retry. */ }
    } finally { if (!request.signal.aborted) setSubmitting(false) }
  }
  const form = view && <Suspense fallback={<output>正在读取连接表单…</output>}><SessionPluginConfigForm collapseHelp config={view.config} submitting={submitting} errors={[]} failure={failure} submitLabel={editing ? "保存并连接" : "连接并验证"} submittingLabel="正在连接…" onCancel={() => editing ? setEditing(false) : onClose()} onSubmit={draft => void submit(draft)} /></Suspense>
  const current = view?.connection ?? connector.connection
  return <Dialog open onOpenChange={open => { if (!open && !submitting) onClose() }}><DialogContent aria-describedby={undefined} className="max-h-[85dvh] overflow-y-auto sm:max-w-[640px]" onEscapeKeyDown={event => { if (submitting) event.preventDefault() }} onInteractOutside={event => { if (submitting) event.preventDefault() }}>
    <DialogTitle className="sr-only">连接 {connector.display_name || connector.name}</DialogTitle>
    <ConfigConnection detail={{ title: connector.display_name || connector.name, icon: <SessionPluginIcon client={client} sessionId={null} plugin={connector} size={44} />, rules: <AccountConnectorRules client={client} name={connector.name} refresh={rulesRefresh} /> }} status={current.status} account={current.account_label} verifiedAt={current.verified_at} busy={submitting} connection={view ? form : <output>{failure || "正在获取认证表单…"}</output>} onEdit={() => setEditing(true)} onDisconnect={async () => { setSubmitting(true); try { const next = await client.connectors.disconnect(connector.name); if (alive.current) { setView(next); setRulesRefresh(value => value + 1) } await onChanged() } finally { if (alive.current) setSubmitting(false) } }} onVerify={async () => { const next = await client.connectors.verify(connector.name); if (alive.current) setView(next); }} />
    {failure && current.status === "connected" && <p role="alert">{failure}</p>}
    {editing && <Dialog open onOpenChange={open => { if (!open && !submitting) setEditing(false) }}><DialogContent aria-describedby={undefined} className="max-h-[85dvh] overflow-y-auto" onEscapeKeyDown={event => { if (submitting) event.preventDefault() }} onInteractOutside={event => { if (submitting) event.preventDefault() }}><DialogTitle>更换账号</DialogTitle><p>保存后旧账号连接会被替换，使用规则保留。</p>{form}</DialogContent></Dialog>}
    <button type="button" disabled={submitting} className={actionClass} onClick={onClose}>返回连接器</button>
  </DialogContent></Dialog>
}

export function AccountConnectors({ client, query = "", sessionId = null, pending, onUse, onSelectedChange, disabledReason, catalog = false, manage = false, onEdit,
  sectionLabel = "连接器", onSearchEmptyChange }: {
  client: BladeClient
  query?: string
  sessionId?: string | null
  pending?: Set<string>
  onUse?: (name: string, label: string, enabled: boolean, icon?: string | null) => Promise<void>
  onSelectedChange?: (items: AccountConnector[]) => void
  disabledReason?: string | null
  manage?: boolean
  onEdit?: (item: AccountConnector) => void
  catalog?: boolean
  sectionLabel?: string
  onSearchEmptyChange?: (empty: boolean) => void
}) {
  const [items, setItems] = useState<AccountConnector[]>([])
  const [editing, setEditing] = useState<AccountConnector | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const deleteDialog = useRef<HTMLDialogElement>(null)
  const [deleting, setDeleting] = useState<AccountConnector | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!deleting) return
    const element = deleteDialog.current
    element?.showModal()
    return () => element?.close()
  }, [deleting])
  const lifetime = useRef<AbortController | null>(null)
  const load = useCallback((signal?: AbortSignal) => sessionId
    ? client.connectors.listForSession(sessionId, { signal })
    : client.connectors.list({ signal }), [client, sessionId])
  const reload = useCallback(async () => {
    const scope = lifetime.current
    const result = await load(scope?.signal)
    if (scope === lifetime.current && !scope?.signal.aborted) { setItems(result.connectors); setFailure(null) }
  }, [load])
  useEffect(() => {
    const abort = new AbortController()
    lifetime.current = abort
    setItems([])
    setEditing(null)
    setLoading(true)
    setFailure(null)
    load(abort.signal).then((value) => {
      if (!abort.signal.aborted) setItems(value.connectors)
    }).catch(async (error) => {
      const message = await failureMessage(error)
      if (!abort.signal.aborted) setFailure(message)
    }).finally(() => { if (!abort.signal.aborted) setLoading(false) })
    return () => abort.abort()
  }, [load])
  const visible = useMemo(() => {
    const result=items.filter((item)=>!HIDDEN_BUILTIN_CONNECTORS.has(item.name)).map((item)=>({...item,active:sessionId?item.active:Boolean(pending?.has(item.name))}))
    if(!sessionId)for(const name of pending??[])if(!HIDDEN_BUILTIN_CONNECTORS.has(name)&&isLocalConnectorName(name)&&!result.some((item)=>item.name===name))result.push({name,display_name:name.split(".").slice(2).join("."),description:"连接器已移除或暂不可用，可取消选择后继续。",source:name.startsWith("connector.builtin.")?"builtin":"personal",operations:0,available:false,active:true,connection:{status:"disconnected",revision:0,account_label:"",verified_at:""}})
    return result
  },[items,pending,sessionId])
  const selected = useRef(onSelectedChange)
  selected.current = onSelectedChange
  useEffect(() => { selected.current?.(visible.filter((item) => item.active)) }, [visible])
  const matching = visible.filter((item) => `${item.display_name} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()))

  const empty = !loading && !failure && matching.length === 0
  const groupEmpty = Boolean(onSearchEmptyChange && query.trim() && empty)
  useEffect(() => { onSearchEmptyChange?.(empty) }, [onSearchEmptyChange, empty])


  if ((groupEmpty || (!catalog && empty)) && !editing) return null

  return (
    <div className={catalog ? "grid gap-4 sm:grid-cols-2 xl:grid-cols-3" : undefined}>
      {!catalog ? <div className="px-3 pt-1 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">{sectionLabel}</div> : null}
      {loading ? <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">正在读取连接器…</p> : null}
      {!loading && !failure && matching.length === 0 ? <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">{query.trim() ? "没有匹配的连接器" : "暂无连接器"}</p> : null}
      {matching.map((item) => {
        const connected = item.connection.status === "connected"
        const label = item.display_name || item.name
        const ConnectIcon = connected ? RefreshCw : Plug
        const rowActionClass = catalog ? actionClass : `${compactActionBaseClass} ${neutralActionClass}`
        const connectionClass = connected ? rowActionClass : catalog
          ? `${actionClass} border-transparent bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] hover:bg-[hsl(var(--primary)/0.9)]`
          : `${compactActionBaseClass} border-[hsl(var(--primary)/0.3)] bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary)/0.16)]`
        const connectAction = (
          <button type="button" disabled={busy || item.available === false} className={connectionClass} onClick={() => { setFailure(null); setEditing(item) }}><ConnectIcon size={catalog ? 14 : 12} aria-hidden="true" />{connected ? "管理" : "连接"}</button>
        )
        const useAction = onUse && (item.active || connected && item.operations > 0) ? (
          <button type="button" disabled={busy || Boolean(disabledReason)} title={disabledReason ?? undefined} className={rowActionClass} onClick={async () => {
            const scope = lifetime.current
            setBusy(true)
            setFailure(null)
            try {
              await onUse(item.name, label, !item.active, item.icon ?? null)
              if (sessionId) await reload()
            } catch (error) {
              const message = await failureMessage(error)
              if (scope === lifetime.current && !scope?.signal.aborted) setFailure(message)
            }
            finally { if (scope === lifetime.current && !scope?.signal.aborted) setBusy(false) }
          }}>{item.active ? <Check size={catalog ? 14 : 12} aria-hidden="true" /> : null}{item.active ? "已启用" : "使用"}</button>
        ) : null
        const statusText = connected ? `已连接${item.connection.account_label ? ` · ${item.connection.account_label}` : ""}${item.name === "connector.builtin.feishu" ? "，按已开通能力提供操作" : item.operations === 0 ? "，尚未配置业务操作" : ""}` : item.connection.status === "auth_required" ? "需要重新认证" : "未连接"
        const shortStatus = connected ? "已连接" : item.connection.status === "auth_required" ? "需要重新认证" : "未连接"
        return (
          <div key={item.name} className={catalog ? "flex flex-col rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5" : "px-3 py-1.5"}>
            <div className={`flex items-center gap-2 ${catalog ? "text-sm" : "text-[11px]"}`}>
              <SessionPluginIcon client={client} sessionId={null} plugin={{ name: item.name, icon: item.icon ?? null }} size={catalog ? 32 : 20} />
              <span className={`min-w-0 truncate font-medium ${catalog ? "flex-1" : ""}`} title={label}>{label}</span>
              {!catalog ? <span className="flex min-w-0 flex-1 items-center gap-1 text-[10px] text-[hsl(var(--muted-foreground))]" title={statusText}>
                <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground)/0.4)]"}`} />
                <span className="truncate">{shortStatus}</span>
              </span> : null}
              {catalog || item.source !== "builtin" ? <span className="shrink-0 rounded-md bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">{item.source === "builtin" ? "内置" : "我创建的"}</span> : null}
              {!catalog ? <>{connectAction}{useAction}</> : null}
            </div>
            {catalog ? <p className="mt-2 flex-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{item.description}</p> : null}
            {catalog ? <div className="mt-3 flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground)/0.4)]"}`} />
              {statusText}
            </div> : null}
            {catalog ? <div className="mt-4 flex items-center gap-2 border-t border-[hsl(var(--border))] pt-4">
              {connectAction}{useAction}
              {manage ? <div className="ml-auto flex items-center gap-1.5">

                {item.source === "personal" ? <>
                  <button type="button" disabled={busy} aria-label="编辑" title="编辑连接器" className={iconActionClass} onClick={() => onEdit?.(item)}><Pencil size={15} aria-hidden="true" /></button>
                  <button type="button" disabled={busy} aria-label="删除" title="删除连接器" className={`${iconActionClass} text-[hsl(var(--destructive))] hover:border-[hsl(var(--destructive)/0.3)] hover:bg-[hsl(var(--destructive)/0.08)]`} onClick={() => setDeleting(item)}><Trash2 size={15} aria-hidden="true" /></button>
                </> : null}
              </div> : null}
            </div> : null}
          </div>
        )
      })}
      {deleting ? <dialog ref={deleteDialog} onCancel={(event) => { event.preventDefault(); if (!busy) setDeleting(null) }} aria-label="删除连接器" className="fixed inset-0 z-50 m-auto w-[min(420px,calc(100%_-_32px))] rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-5 text-[hsl(var(--popover-foreground))] shadow-xl">
        <p className="text-sm">删除「{deleting.display_name || deleting.name}」及其连接信息？需要使用时可以重新创建。</p>
        <div className="mt-4 flex justify-end gap-3">
          <button type="button" disabled={busy} className={actionClass} onClick={() => setDeleting(null)}>取消</button>
          <button type="button" disabled={busy} className={`${actionClass} border-transparent bg-[hsl(var(--destructive))] text-white hover:bg-[hsl(var(--destructive)/0.9)]`} onClick={async () => {
            setBusy(true)
            try { await client.connectors.delete(deleting.name); setDeleting(null); await reload() }
            catch (error) { setFailure(await failureMessage(error)); setDeleting(null) }
            finally { setBusy(false) }
          }}>{busy ? "正在删除…" : "确认删除"}</button>
        </div>
      </dialog> : null}
      {failure ? <div role="alert" className="px-3 py-1 text-xs text-[hsl(var(--destructive))]">{failure}<button type="button" className={`${actionClass} ml-2`} onClick={() => { void reload().catch(() => setFailure("读取失败，请重试")) }}>重试</button></div> : null}
      {editing && ["device", "managed"].includes(editing.authorization?.type ?? "") ? <DeviceDialog key={editing.name} client={client} connector={editing} onChanged={reload} onClose={() => { setEditing(null); void reload() }} /> : editing?.authorization?.type === "browser" ? <BrowserConnectionDialog key={editing.name} connector={editing} client={client} name={editing.name} label={editing.display_name || editing.name} onClose={() => {
        setEditing(null)
        void reload().catch(() => setFailure("读取失败，请重试"))
      }} /> : editing ? <ConnectionDialog key={editing.name} client={client} onChanged={reload} connector={editing} onClose={() => setEditing(null)} onConnected={async () => {
        const scope = lifetime.current
        await reload()
        if (scope !== lifetime.current || scope?.signal.aborted) return
        if (onUse && editing.operations > 0 && !disabledReason) {
          await onUse(editing.name, editing.display_name || editing.name, true)
          if (sessionId) await reload()
        }
      }} /> : null}
    </div>
  )
}
