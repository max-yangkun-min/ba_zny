import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import type { AccountConnector, BladeClient, ConnectorConnectionView } from "@blade-hq/agent-client/internal"
import { Check, Pencil, Plug, RefreshCw, Trash2, Unplug } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { SessionPluginIcon } from "./SessionPluginIcon"
import { AccountConnectorRules } from "./AccountConnectorRules"
import { ConnectorConnection } from "./ConnectorConnection"
import { BrowserConnectionDialog } from "./BrowserConnectionDialog"
import { SessionPluginConfigForm } from "./SessionPluginConfigForm"

const actionBaseClass = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50"
const actionClass = `${actionBaseClass} px-3`
const iconActionClass = `${actionBaseClass} w-8 p-0`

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
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close() }, [])
  return <dialog ref={dialog} aria-label={`连接 ${connector.display_name || connector.name}`} onCancel={(event) => { event.preventDefault(); onClose() }} className="fixed inset-0 m-auto max-h-[85vh] w-[min(640px,90vw)] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))] backdrop:bg-black/40">
    <ConnectorConnection type={connector.authorization?.type === "managed" ? "managed" : "device"} read={() => client.connectors.authorization(connector.name)} act={(action, options) => client.connectors.authorize(connector.name, action, undefined, options)} plan={capabilities => client.connectors.authorizationPlan(connector.name, capabilities)} diagnostics={() => client.connectors.diagnostics(connector.name)} onChanged={async () => {await onChanged();setRulesRefresh(value => value+1)}} onDisable={() => client.connectors.disconnect(connector.name)} />
    <AccountConnectorRules client={client} name={connector.name} refresh={rulesRefresh} />
    <button type="button" className={actionClass} onClick={onClose}>返回连接器</button>
  </dialog>
}

function ConnectionDialog({ client, connector, onConnected, onClose }: {
  client: BladeClient
  connector: AccountConnector
  onConnected: () => Promise<void>
  onClose: () => void
}) {
  const [view, setView] = useState<ConnectorConnectionView | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [connected, setConnected] = useState(false)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const connectionRequest = useRef<AbortController | null>(null)
  useEffect(() => () => connectionRequest.current?.abort(), [])
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  useEffect(() => {
    const abort = new AbortController()
    client.connectors.read(connector.name, { signal: abort.signal }).then((value) => {
      if (!abort.signal.aborted) setView(value)
    }).catch(async (error) => {
      const message = await failureMessage(error)
      if (!abort.signal.aborted) setFailure(message)
    })
    return () => abort.abort()
  }, [client, connector.name])

  return (
    <dialog
      ref={dialog} aria-label={`连接 ${connector.display_name || connector.name}`}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/40 p-0 open:flex"
      onCancel={(event) => { event.preventDefault(); if (!submitting) onClose() }}
    >
      <div className="max-h-[80vh] w-[min(448px,calc(100%_-_32px))] overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-4 text-[hsl(var(--popover-foreground))] shadow-lg">
        <div className="mb-3 text-sm font-medium">连接 {connector.display_name || connector.name}</div>
        <p className="mb-3 text-xs text-[hsl(var(--muted-foreground))]">{view?.config.state === "not_required" ? "无需填写账号，验证连接后即可使用。" : "填写你的账号信息，验证通过后可在对话中使用。"}</p>
        {!view ? <div className="text-xs">{failure || "正在获取认证表单…"}</div> : !connected ? (
          <SessionPluginConfigForm
            config={view.config} submitting={submitting} errors={[]} failure={failure}
            submitLabel="连接并验证" submittingLabel="正在连接…" onCancel={onClose}
            onSubmit={async (draft) => {
              setSubmitting(true)
              setFailure(null)
              const request = new AbortController()
              connectionRequest.current = request
              try {
                const connected = await client.connectors.connect(connector.name, {
                  expected_revision: view.config.revision, set: draft.set, remove: draft.remove,
                }, { signal: request.signal })
                if (request.signal.aborted) return
                setView(connected)
                setConnected(true)
                try { await onConnected() }
                catch { if(!request.signal.aborted)setFailure("已连接，但列表或对话状态未能刷新。请返回后重试刷新或启用。"); return }
                if (!request.signal.aborted) onClose()
              } catch (error) {
                if (request.signal.aborted) return
                setFailure(await failureMessage(error))
                // A failed login may still have saved the configuration. Reload
                // its revision so retry doesn't submit a stale version.
                try { setView(await client.connectors.read(connector.name)) } catch { /* Keep the form. */ }
              } finally { if (!request.signal.aborted) setSubmitting(false) }
            }}
          />
        ) : null}
        <AccountConnectorRules client={client} name={connector.name} />
        {connected ? <output className="block text-sm">{failure || "账号已连接。"}</output> : null}
        {!view || connected ? <button type="button" className={`${actionClass} mt-3`} onClick={onClose}>关闭</button> : null}
      </div>
    </dialog>
  )
}

export function AccountConnectors({ client, query = "", sessionId = null, pending, onUse, onSelectedChange, disabledReason, catalog = false, manage = false, onEdit }: {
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
    const result=items.map((item)=>({...item,active:sessionId?item.active:Boolean(pending?.has(item.name))}))
    if(!sessionId)for(const name of pending??[])if(isLocalConnectorName(name)&&!result.some((item)=>item.name===name))result.push({name,display_name:name.split(".").slice(2).join("."),description:"连接器已移除或暂不可用，可取消选择后继续。",source:name.startsWith("connector.builtin.")?"builtin":"personal",operations:0,available:false,active:true,connection:{status:"disconnected",revision:0,account_label:"",verified_at:""}})
    return result
  },[items,pending,sessionId])
  const selected = useRef(onSelectedChange)
  selected.current = onSelectedChange
  useEffect(() => { selected.current?.(visible.filter((item) => item.active)) }, [visible])
  const matching = visible.filter((item) => `${item.display_name} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <div className={catalog ? "grid gap-4 sm:grid-cols-2 xl:grid-cols-3" : undefined}>
      {!catalog ? <div className="px-3 pt-1 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">连接器</div> : null}
      {loading ? <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">正在读取连接器…</p> : null}
      {!loading && !failure && matching.length === 0 ? <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">{query.trim() ? "没有匹配的连接器" : "暂无连接器"}</p> : null}
      {matching.map((item) => {
        const connected = item.connection.status === "connected"
        const label = item.display_name || item.name
        const ConnectIcon = connected ? RefreshCw : Plug
        const connectionClass = `${actionClass} ${!connected ? "border-transparent bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] hover:bg-[hsl(var(--primary)/0.9)]" : ""}`
        const connectAction = (
          <button type="button" disabled={busy || item.available === false} className={connectionClass} onClick={() => { setFailure(null); setEditing(item) }}><ConnectIcon size={14} aria-hidden="true" />{["device", "managed"].includes(item.authorization?.type ?? "") ? "管理授权" : connected ? "管理连接" : "连接"}</button>
        )
        const useAction = onUse && (item.active || connected && item.operations > 0) ? (
          <button type="button" disabled={busy || Boolean(disabledReason)} title={disabledReason ?? undefined} className={actionClass} onClick={async () => {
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
          }}>{item.active ? <Check size={14} aria-hidden="true" /> : null}{item.active ? "已启用" : "使用"}</button>
        ) : null
        return (
          <div key={item.name} className={catalog ? "flex flex-col rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5" : "px-3 py-1.5"}>
            <div className={`flex items-center gap-2 ${catalog ? "text-sm" : "text-[11px]"}`}>
              <SessionPluginIcon client={client} sessionId={null} plugin={{ name: item.name, icon: item.icon ?? null }} size={catalog ? 32 : 20} />
              <span className="min-w-0 flex-1 truncate font-medium" title={label}>{label}</span>
              <span className="shrink-0 rounded-md bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">{item.source === "builtin" ? "内置" : "我创建的"}</span>
              {!catalog ? <>{connectAction}{useAction}</> : null}
            </div>
            {catalog ? <p className="mt-2 flex-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{item.description}</p> : null}
            <div className="mt-3 flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground)/0.4)]"}`} />
              {connected ? `已连接${item.connection.account_label ? ` · ${item.connection.account_label}` : ""}${item.name === "connector.builtin.feishu" ? "，按已开通能力提供操作" : item.operations === 0 ? "，尚未配置业务操作" : ""}` : item.connection.status === "auth_required" ? "需要重新认证" : "未连接"}
            </div>
            {catalog ? <div className="mt-4 flex items-center gap-2 border-t border-[hsl(var(--border))] pt-4">
              {connectAction}{useAction}
              {manage ? <div className="ml-auto flex items-center gap-1.5">
                {<button type="button" disabled={busy} aria-label={["device", "managed"].includes(item.authorization?.type ?? "") ? "停用 BA 连接" : "断开"} title={["device", "managed"].includes(item.authorization?.type ?? "") ? "仅停用 BA，SuperWork 账号和消息订阅保留" : "断开连接"} className={iconActionClass} onClick={async () => {
                  setBusy(true)
                  try { await client.connectors.disconnect(item.name); await reload() }
                  catch (error) { setFailure(await failureMessage(error)) }
                  finally { setBusy(false) }
                }}><Unplug size={15} aria-hidden="true" /></button>}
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
      {editing && ["device", "managed"].includes(editing.authorization?.type ?? "") ? <DeviceDialog key={editing.name} client={client} connector={editing} onChanged={reload} onClose={() => { setEditing(null); void reload() }} /> : editing?.authorization?.type === "browser" ? <BrowserConnectionDialog key={editing.name} client={client} name={editing.name} label={editing.display_name || editing.name} onClose={() => {
        setEditing(null)
        void reload().catch(() => setFailure("读取失败，请重试"))
      }} /> : editing ? <ConnectionDialog key={editing.name} client={client} connector={editing} onClose={() => setEditing(null)} onConnected={async () => {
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
