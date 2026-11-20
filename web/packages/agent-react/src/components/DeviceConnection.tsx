import { ConnectorDetail, type ConnectorDetailOptions, type ConnectorDetailAction } from "./ConnectorDetail"
import { useEffect, useRef, useState } from "react"
import { Switch } from "@blade-hq/ui/composites/switch"
import { QRCodeSVG } from "qrcode.react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@blade-hq/ui/composites/alert-dialog"
import { defaultCapabilities, FeishuCapabilitySelection, type BusinessCapability } from "./FeishuCapabilitySelection"
import { ConnectorAuthorizationProgress } from "./ConnectorAuthorizationProgress"
import { FeishuPermissionStatus } from "./FeishuPermissionStatus"
import { ConnectorRuntimeDiagnostics } from "./ConnectorRuntimeDiagnostics"
import type {
  ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions,
  ConnectorAuthorizationPlan, ConnectorCapability, ConnectorDiagnostics, ConnectorPermission,
} from "@blade-hq/agent-client"

const statusLabels: Record<ConnectorCapability["status"], string> = {
  available: "可用", not_selected: "未选择", permission_required: "应用权限未生效",
  user_auth_required: "需要本人授权", app_required: "需要连接应用", unsupported: "暂不支持",
  unknown: "待核验", temporarily_unavailable: "暂时不可用",
}
const stateLabels: Record<string, string> = {
  running: "进行中", waiting: "等待处理", succeeded: "已完成", failed: "未完成",
  cancelled: "已取消", completed: "已完成", partial: "部分完成", expired: "已过期",
}
const auditLabels: Record<string, string> = {
  "connection.created": "创建连接", "authorization.step": "执行授权步骤",
  "authorization.failed": "当前授权步骤未完成", "authorization.granted": "本人授权已保存",
  "permissions.check_unknown": "应用权限尚无法核实", "credential.refreshed": "本人授权已续期",
  "subscription.bound": "助手消息订阅已接入", "subscription.updated": "助手消息订阅已更新",
  "connection.disconnected": "飞书连接已断开", "tool.started": "开始处理飞书操作",
  "tool.failed": "飞书操作未完成", "tool.completed": "飞书操作已完成", "send.unknown": "发送结果待确认",
}
const button = "rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] px-3 py-2 text-sm disabled:opacity-50"

function authorizationURL(value: string | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    const official = ["feishu.cn", "larksuite.com", "larkoffice.com"].some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    return official && url.protocol === "https:" && !url.username && !url.password && !url.port ? url.href : null
  } catch { return null }
}

function permissionNoticeKey(name: string, connection: ConnectorAuthorization, permissions: ConnectorPermission[]): string {
  const scopes = JSON.stringify([...new Set(permissions.map(item => JSON.stringify([item.identity, item.scope])))].sort())
  let hash = 2166136261
  for (let index = 0; index < scopes.length; index++) hash = Math.imul(hash ^ scopes.charCodeAt(index), 16777619)
  return `blade-connector-notice:${name}:${JSON.stringify([connection.connection_id ?? "", connection.app_id ?? ""])}:${(hash >>> 0).toString(16)}`
}

// All hosts use this surface; callbacks keep authentication and subscription URLs server-side.
export function DeviceConnection({ read, act, diagnostics, onChanged, bindDelivery = false, onDisable, initialPage = "connection", authorizationCapabilities, autoAuthorize = false, detail, authorizationDescription, onAuthorizationDismiss }: {
  detail?: ConnectorDetailOptions
  read: () => Promise<ConnectorAuthorization>
  act: (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>
  plan?: (capabilities: string[]) => Promise<ConnectorAuthorizationPlan>
  diagnostics?: () => Promise<ConnectorDiagnostics>
  onChanged: () => Promise<unknown>
  bindDelivery?: boolean
  onDisable?: () => Promise<unknown>
  initialPage?: "connection" | "manage"
  /** A chat recovery opens only the failed operation, without another selection. */
  authorizationCapabilities?: string[]
  /** Exact business explanation supplied by a recovery card host. */
  authorizationDescription?: string
  /** Close a card dialog while its link remains usable in other channels. */
  onAuthorizationDismiss?: () => void
  /** A user opened the chat connection card; begin the official QR flow. */
  autoAuthorize?: boolean
}) {
  const [view, setView] = useState<ConnectorAuthorization | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [page, setPage] = useState<"connection" | "select" | "manage" | "help">(initialPage)
  const [diagnosticView, setDiagnosticView] = useState<ConnectorDiagnostics | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [removingConnectionID, setRemovingConnectionID] = useState<string | null>(null)
  const callbacks = useRef({ read, act, diagnostics, onChanged, onDisable })
  callbacks.current = { read, act, diagnostics, onChanged, onDisable }
  const live = useRef(false)
  const inFlight = useRef(false)
  const initialized = useRef(false)
  const flow = useRef<{ enable: boolean; capabilities: string[]; focus: string[]; bootstrap?: boolean } | null>(null)
  const linking = useRef(false)
  const newConnection = useRef(false)

  async function readConnection() {
    // A successful server response can still be delayed or lost in transport.
    // Bound the loading screen; a late response must not overwrite a retry.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        callbacks.current.read(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Connection read timed out")), 15000) }),
      ])
    } finally { clearTimeout(timer) }
  }

  function accept(value: ConnectorAuthorization) {
    // Once resolved, a later recurrence must not inherit an old collapsed notice.
    if (value.permissions && !value.permissions.some(item => item.app_status === "missing")) {
      try {
        const prefix = `blade-connector-notice:${detail?.name ?? "connector.builtin.feishu"}:`
        for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key)
      } catch { /* Storage may be unavailable; keep the default in-memory behavior. */ }
    }
    setView(value)
    const activationKnown = typeof value.activation_pending === "boolean"
    if (activationKnown) {
      newConnection.current = value.activation_pending === true
      if (flow.current) flow.current.enable = newConnection.current || value.enabled !== false
    }
    // Before registration the robot set only bootstraps the official flow.
    // SW owns the recommended selection prepared during first activation.
    if (flow.current && (newConnection.current || flow.current.bootstrap) && value.selected_capabilities !== undefined) {
      flow.current.capabilities = value.selected_capabilities
    }
    // A PA start may combine several pending cards into this same consent.
    if (flow.current && value.authorization_url && matchesRequestedAuthorization(value)) {
      flow.current.capabilities = [...new Set([...flow.current.capabilities, ...(value.authorization_result?.capabilities ?? [])])]
    }
    if (!initialized.current) {
      initialized.current = true
      setSelected(value.app_id ? value.selected_capabilities ?? [] : defaultCapabilities(value.capabilities ?? []))
      if (!activationKnown) newConnection.current = !value.app_id
      linking.current = value.phase === "app"
      if (["app", "user", "permissions"].includes(value.phase) && value.authorization_url || value.current_step?.state === "verifying" && value.current_step.action === "poll") flow.current = { enable: newConnection.current || value.enabled !== false, capabilities: [...new Set([...(value.selected_capabilities ?? []), ...(value.authorization_result?.capabilities ?? [])])], focus: value.authorization_result?.capabilities ?? value.selected_capabilities ?? [], bootstrap: !value.app_id || newConnection.current }
      if (!flow.current && matchesRequestedAuthorization(value) && value.app_id && value.authorization_result && value.authorization_result.status!=="complete" && value.authorization_result.capabilities.length) {const focus=value.authorization_result.capabilities;flow.current={enable:newConnection.current || value.enabled!==false,capabilities:[...new Set([...(value.selected_capabilities??[]),...focus])],focus}}
      if (!value.app_id) setPage("select")
    }
  }
  useEffect(() => {
    live.current = true
    void readConnection().then(value => { if (live.current) accept(value) }).catch(() => { if (live.current) setError("读取连接状态失败，请重试。") })
    return () => { live.current = false }
  }, [])

  const matchesRequestedAuthorization = (value: ConnectorAuthorization) => !authorizationCapabilities?.length || !!value.authorization_result && authorizationCapabilities.every(id => value.authorization_result!.capabilities.includes(id))
  const canCompleteInitial = (value: ConnectorAuthorization) => value.activation_pending === true && !authorizationCapabilities?.length && !!value.app_id && !value.error && (value.capabilities ?? []).some(item => (value.selected_capabilities ?? []).includes(item.id) && item.status === "available")
  const canReceive = (value: ConnectorAuthorization) => (value.capabilities ?? []).some(item =>
    (value.selected_capabilities ?? selected).includes(item.id) && item.id.startsWith("bot_receive_") &&
    (item.status === "available" || item.status === "unknown" && item.evidence === "platform_scope_query"))
  const isExpired = (value: ConnectorAuthorization) => !!value.expires_at && value.expires_at <= Date.now() / 1000
  const isWaiting = (value: ConnectorAuthorization) => !isExpired(value) && matchesRequestedAuthorization(value) && (["app", "user", "permissions"].includes(value.phase) && Boolean(value.authorization_url) || value.current_step?.state === "verifying" && value.current_step.action === "poll")
  async function changed() {
    try { await callbacks.current.onChanged() }
    catch { if (live.current) setNotice("连接状态已保存，列表刷新失败，请稍后刷新。") }
  }
  async function run(action: ConnectorAuthorizationAction, options: ConnectorAuthorizationOptions = {}) {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError(""); setNotice("")
    try {
      if (action === "cancel") { flow.current = null; linking.current = false }
      let value = await callbacks.current.act(action, options)
      if (!live.current) return
      if (action === "finish" && !value.error) newConnection.current = false
      accept(value)
      // The server advances authorization one public QR at a time. Finalizing the
      // selected set and PA delivery never depend on every optional grant succeeding.
      // A structured attempt error requires user action: finish could erase an
      // identity mismatch or rejection, so it cannot be used as an automatic retry.
      if (!value.error && action === "poll" && !isWaiting(value) && value.app_id && linking.current) {
        linking.current = false
        setSelected(defaultCapabilities(value.capabilities ?? []))
        setPage("select")
      }
      if (!value.error && ((action === "authorize" || action === "poll" || action === "check" && (value.authorization_result?.status==="complete" || canCompleteInitial(value))) && !isWaiting(value) || action === "finish") && value.app_id && flow.current) {
        const target = flow.current
        if (!matchesRequestedAuthorization(value)) {setError("无法核实当前授权对应的权限，暂不展示二维码。请重新检查本次操作。");await changed();return}
        if(action!=="finish" && value.authorization_result && value.authorization_result.status!=="complete" && !canCompleteInitial(value)) {
          setPage("connection"); await changed(); return
        }
        if (action !== "finish") value = await callbacks.current.act("finish", { capabilities: target.capabilities, enable: target.enable })
        if (!live.current) return
        accept(value)
        if (value.error) { await changed(); return }
        newConnection.current = false
        flow.current = null
        if (bindDelivery && canReceive(value) && value.subscription_state !== "paused") {
          try { value = await callbacks.current.act("bind"); if (!live.current) return; accept(value) }
          catch { setNotice("飞书能力已保存，接入助手消息未完成。可在管理连接中重试，不需要重新扫码。") }
        }
        setPage("connection")
      }
      if (action === "cancel") { setNotice("已取消本次授权，已经开通的能力继续保留。"); setPage("connection") }
      await changed()
    } catch {
      if (live.current) setError("本次操作未完成，已有授权继续保留。请重试当前项目，或查看连接帮助。")
      try { const current = await readConnection(); if (live.current) accept(current) } catch { /* Keep the last known state. */ }
    } finally { inFlight.current = false; if (live.current) setBusy(false) }
  }
  const start = (retryIDs?: string[]) => {
    let focus = retryIDs ?? defaultCapabilities((view?.capabilities ?? []).filter(item => view?.app_id || item.identity === "bot"))
    if (!view?.app_id && !focus.length) {
      focus = capabilities.filter(item => item.identity === "bot" && item.default && item.status !== "unsupported").map(item => item.id)
      if (!focus.length && view?.catalog_unavailable) focus = (view.selected_capabilities ?? []).filter(id => ["bot_send", "bot_receive_p2p", "bot_receive_at", "bot_receive_group"].includes(id))
    }
    // Complete selections replace the enabled set only at finish. A focused
    // repair preserves every other selected capability, including pending ones.
    const target = [...new Set([...(view?.app_id ? view.selected_capabilities ?? [] : []), ...focus])]
    if (!view?.app_id) { linking.current = false; flow.current = { enable: true, capabilities: target, focus, bootstrap: true }; void run("authorize", { capabilities: focus }); return }
    flow.current = { enable: newConnection.current || view.enabled !== false, capabilities: target, focus: [...focus] }
    void run("authorize", { capabilities: focus })
  }
  const retryCurrent = () => {
    if (flow.current) { flow.current.enable = newConnection.current || view?.enabled !== false; void run("authorize", { capabilities: flow.current.focus }) }
    else start(failedUser.length ? failedUser.map(item => item.id) : selected)
  }
  const automaticStarted = useRef(false)
  useEffect(() => {
    if ((!authorizationCapabilities?.length && !autoAuthorize) || !view || automaticStarted.current) return
    automaticStarted.current = true
    if (!isWaiting(view) && !(!isExpired(view) && matchesRequestedAuthorization(view) && view.authorization_result?.mode==="manual" && (!authorizationCapabilities?.length || view.authorization_result.capabilities.length===authorizationCapabilities.length))) start(authorizationCapabilities)
  }, [view, authorizationCapabilities, autoAuthorize])
  const initialCompletionStarted = useRef(false)
  useEffect(() => {
    if (!view || !view.authorization_result || isWaiting(view) || busy || error || initialCompletionStarted.current || !canCompleteInitial(view)) return
    initialCompletionStarted.current = true
    automaticStarted.current = true
    const capabilities = view.selected_capabilities ?? []
    flow.current = {enable:true, capabilities, focus:capabilities}
    void run("finish", {capabilities, enable:true})
  }, [view, busy, error, authorizationCapabilities])
  async function addCapabilities() { start() }
  async function refresh() {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError("")
    try { const value = await readConnection(); if (live.current) { if (view?.catalog_unavailable && !value.app_id) initialized.current = false; accept(value) } }
    catch { if (live.current) setError("读取连接状态失败，请重试。") }
    finally { inFlight.current = false; if (live.current) setBusy(false) }
  }
  async function removeConnection(connectionID: string) {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError(""); setNotice("")
    try {
      const value = await callbacks.current.act("remove", { expected_connection_id: connectionID })
      if (!live.current) return
      if (value.error) { setError(value.error.message); return }
      // Removal is already complete even when the new catalog is unavailable.
      // Never recover this state by reading or retaining the previous identity.
      flow.current = null; linking.current = false; newConnection.current = true; initialized.current = false
      setSelected([]); setDiagnosticView(null); setRemovingConnectionID(null)
      accept(value); setPage("select")
      setNotice(value.catalog_unavailable ? "旧连接已移除，能力目录暂时无法读取。可以重新读取工作能力，或点击连接飞书继续。" : "旧连接已移除，历史消息和排查日志保留。点击连接飞书，重新选择或创建应用。")
      await changed()
    } catch {
      if (live.current) setError("移除连接未完成，当前连接信息已保留。请重试；如仍失败，可在连接帮助中查看记录。")
    } finally { inFlight.current = false; if (live.current) setBusy(false) }
  }
  async function inspect() {
    if (inFlight.current || !callbacks.current.diagnostics) return
    inFlight.current = true; setBusy(true); setError("")
    try { const value = await callbacks.current.diagnostics(); if (live.current) { setDiagnosticView(value); accept(value.connection) } }
    catch { if (live.current) setError("排查记录暂不可用，请稍后重试。") }
    finally { inFlight.current = false; if (live.current) setBusy(false) }
  }
  const waiting = view ? isWaiting(view) : false
  const verifying = view?.current_step?.state === "verifying" && view.current_step.action === "poll"
  useEffect(() => {
    if (!waiting || busy || error || view?.error) return
    const timer = setTimeout(() => { void run("poll", view?.attempt_id ? { attempt_id: view.attempt_id } : {}) }, 5000)
    return () => clearTimeout(timer)
  }, [view, busy, error, waiting])

  const capabilities: BusinessCapability[] = view?.capabilities ?? []
  const active = capabilities.filter(item => item.status === "available")
  const pending = capabilities.filter(item => (view?.selected_capabilities ?? []).includes(item.id) && item.status !== "available" && item.status !== "unsupported")
  const pendingPermissions = pending.filter(item => item.status === "permission_required" || item.status === "unknown" && item.evidence !== "platform_scope_query")
  const failedUser = pending.filter(item => item.identity === "user" && item.status === "user_auth_required")
  const categories = [...new Set(active.map(item => item.category_name || item.category || "其他工作能力"))]
  const subscription = view?.subscription_state ?? (view?.delivery_bound ? "enabled" : "not_bound")
  const url = waiting && !(view?.expires_at && view.expires_at <= Date.now() / 1000) ? authorizationURL(view?.authorization_url) : null
  const receptionNeedsTest = capabilities.some(item => item.id.startsWith("bot_receive_") && item.status === "unknown" && item.evidence === "platform_scope_query")
  const finishExisting = () => { const target = flow.current ?? { enable: view?.enabled === true, capabilities: view?.selected_capabilities ?? selected, focus: view?.selected_capabilities ?? selected }; target.enable = newConnection.current || view?.enabled !== false; flow.current = target; void run("finish", { capabilities: target.capabilities, enable: target.enable }) }
  const preserveDisabled = Boolean(view?.app_id && view.enabled === false && !newConnection.current)
  const back = <button type="button" className="text-xs underline opacity-70" disabled={busy} onClick={() => setPage(view?.app_id ? "connection" : "select")}>返回飞书</button>
  const authorizationContent = <>{(autoAuthorize || authorizationCapabilities?.length) && busy && !waiting && !error && !view?.error ? <output className="block text-sm">正在处理飞书授权…</output> : waiting ? <div className="space-y-4 rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-5 text-center">
      <h4 className="font-medium">{view?.phase === "app" ? "在飞书选择或创建应用" : view?.phase === "permissions" ? "在飞书确认并开通权限" : "请在飞书确认本次授权"}</h4><p className="text-xs opacity-70">{authorizationDescription || view?.current_step?.message || "完成当前步骤后自动继续，已有能力始终保留。"}</p>
      {url ? <>{new TextEncoder().encode(url).length <= 2200 ? <QRCodeSVG value={url} size={180} marginSize={4} title="飞书授权二维码" className="mx-auto rounded-lg bg-white" /> : <p className="text-xs opacity-70">授权项目较多，请打开飞书授权页面继续。</p>}<a href={url} target="_blank" rel="noopener noreferrer" className="block text-sm underline">打开飞书授权页面</a></> : verifying ? <output className="block text-sm">{view?.error ? "核验暂未完成，请点击“我已完成授权”重试。" : "正在核验授权结果，请稍候。"}</output> : <p role="alert" className="text-sm">当前二维码已过期或无法验证，请重试本次授权。</p>}
      {view?.expires_at && <p className="text-xs opacity-70">有效至 {new Date(view.expires_at * 1000).toLocaleTimeString()}</p>}
      <div className="flex flex-wrap justify-center gap-3"><button type="button" className={button} disabled={busy} onClick={() => void run("poll", view?.attempt_id ? { attempt_id: view.attempt_id } : {})}>{busy ? "正在确认…" : "我已完成授权"}</button><button type="button" className={button} disabled={busy} onClick={() => onAuthorizationDismiss ? onAuthorizationDismiss() : void run("cancel", view?.attempt_id ? { attempt_id: view.attempt_id } : {})}>暂时取消</button>{!url && !verifying && <button type="button" className={button} disabled={busy} onClick={retryCurrent}>重试本次授权</button>}</div>
      {view?.phase === "permissions" && <button type="button" className="text-xs underline" disabled={busy} onClick={finishExisting}>先使用已开通能力，其他稍后处理</button>}
    </div> : view && page === "select" ? <>
      {view.app_id ? back : <p className="text-sm">首次连接需要扫码两次：先关联飞书应用，再确认本人授权。选已有应用时第二次也不能省，飞书要求你本人同意，助手才能读取你的消息。</p>}<FeishuCapabilitySelection capabilities={capabilities} permissions={view.permissions} operations={view.operations} domains={view.domains} selected={selected} onChange={setSelected} disabled={busy} />
      {view.catalog_unavailable && <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>重新读取工作能力</button>}
      <div className="flex items-center justify-between gap-3 border-t border-[color-mix(in_srgb,currentColor_18%,transparent)] pt-4"><p className="text-xs opacity-70">权限由飞书官方页面统一选择，已有授权继续保留。</p><button type="button" className={`${button} border-blue-600 bg-blue-600 text-white`} disabled={busy || Boolean(view.app_id) && !selected.length} onClick={() => start()}>{busy ? "正在准备授权…" : view.app_id ? preserveDisabled ? "补充授权并保存" : "前往飞书授权" : "连接飞书"}</button></div>
      {preserveDisabled && <p className="text-xs">此助手当前停用，新增授权不会自动启用。需要时可在管理连接中重新启用。</p>}
    </> : null}</>
  const diagnosticContent = view && <>      <p className="text-sm">只处理未完成的项目，已经开通的能力不需要重新申请。</p>
      {pending.map(item => <div key={item.id} className="rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-3 text-sm"><p>{item.name}</p><p className="text-xs">{item.reason || item.next_action || statusLabels[item.status]}{item.actor ? ` · 由${item.actor}处理` : ""}</p></div>)}
      <button type="button" className={button} disabled={busy} onClick={() => void run("check")}>重新检查连接</button>
      {view.app_id && <a className="block text-xs underline" href={`https://open.feishu.cn/app/${encodeURIComponent(view.app_id)}/auth`} target="_blank" rel="noopener noreferrer">在飞书查看权限、发布与可用范围</a>}
      <details className="rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-3 text-xs"><summary className="cursor-pointer">高级排查信息</summary><div className="space-y-3 pt-3"><p>连接编号：{view.connection_id || "尚未创建"}</p><p>排查编号：{view.error?.trace_id || view.trace_id || "暂无记录"}</p><p>记录不包含凭据与消息正文。</p>{view.steps?.length ? <ol className="space-y-2">{view.steps.map((step, index) => <li key={`${step.id}:${index}`}>{stateLabels[step.state] ?? step.state}：{step.message}</li>)}</ol> : null}{diagnostics && <button type="button" className={button} disabled={busy} onClick={() => void inspect()}>读取排查记录</button>}{diagnosticView?.runtime && <ConnectorRuntimeDiagnostics runtime={diagnosticView.runtime} />}{diagnosticView && <ol className="space-y-3">{diagnosticView.audit_events.map((event, index) => <li key={event.id ?? index}>{event.message ?? auditLabels[event.type ?? ""] ?? "连接状态记录"}{event.code && <p>原因编号：{event.code}</p>}{event.platform_code && <p>飞书错误码：{event.platform_code}</p>}{event.platform_request_id && <p>飞书请求编号：{event.platform_request_id}</p>}{event.trace_id && <p>排查编号：{event.trace_id}</p>}</li>)}</ol>}</div></details></>
  if (detail) {
    const hasConnection = Boolean(view?.app_id)
    const needsAttention = hasConnection && Boolean(view?.permissions?.some(item => item.app_status === "missing") || view?.error || pendingPermissions.length || failedUser.length || view?.activation_pending || view?.enabled === false)
    const disable = async () => {
      if (inFlight.current) return
      inFlight.current = true; setBusy(true)
      try { await callbacks.current.onDisable?.(); const value = await callbacks.current.read(); if (live.current) accept(value); await changed() }
      finally { inFlight.current = false; if (live.current) setBusy(false) }
    }
    const missingApp = (view?.permissions ?? []).filter(item => item.app_status === "missing")
    const permissionActions = <div className="flex flex-wrap items-center gap-3">{view?.app_id && <a className={`${button} inline-flex items-center`} href={`https://open.feishu.cn/app/${encodeURIComponent(view.app_id)}/auth`} target="_blank" rel="noopener noreferrer">打开飞书权限管理</a>}<button type="button" className="min-h-10 text-xs underline disabled:opacity-50" disabled={busy} onClick={() => void run("check")}>我已处理，重新核验</button></div>
    const actions: ConnectorDetailAction[] = [
      { id: "check", description: "检查最新权限开通情况", label: "重新核验权限", run: () => run("check") },
      { id: "permissions", description: "查看全部权限及开通情况", label: "飞书官方推荐权限", page: <div className="space-y-4"><FeishuPermissionStatus permissions={view?.permissions ?? []} template={view?.permission_template} expanded hideScopes />{permissionActions}<ConnectorAuthorizationProgress result={view?.authorization_result} onCheck={() => void run("check")} busy={busy} />{pendingPermissions.length > 0 && <button type="button" className={button} disabled={busy} onClick={() => start(pendingPermissions.map(item => item.id))}>继续开通未完成的权限</button>}{failedUser.length > 0 && <button type="button" className={button} disabled={busy} onClick={() => start(failedUser.map(item => item.id))}>仅补充未完成的本人授权</button>}{view?.activation_pending && active.length > 0 && <button type="button" className={button} disabled={busy} onClick={finishExisting}>先使用已开通能力，其他稍后处理</button>}<button type="button" className={button} disabled={busy} onClick={() => { setPage("select"); start() }}>补充授权</button></div> },
      ...(hasConnection ? [{ id: "disable", description: "只影响此助手，飞书授权和消息接收保留", label: view?.enabled === false ? "重新启用" : "在此助手中停用", run: view?.enabled === false ? () => run("finish", { capabilities: view.selected_capabilities ?? selected, enable: true }) : disable, disabled: !onDisable && view?.enabled !== false, confirmation: { title: view?.enabled === false ? "重新启用飞书？" : "在此助手中停用飞书？", description: "只影响此助手使用飞书，飞书授权和消息接收保留。" } }] : []),
      { id: "diagnostics", description: "诊断信息、最近事件和日志", label: "遇到问题？", run: inspect, page: <div className="space-y-4">{diagnosticContent}{bindDelivery && view && canReceive(view) && subscription !== "paused" && <button type="button" className={button} disabled={busy} onClick={() => void run("bind")}>更新助手接收地址</button>}</div> },
      { id: "help", description: "查看连接和使用说明", label: "使用帮助", page: <div className="space-y-3"><p>可以让助手收发消息、查看日程和文档。未开通的权限会在用到时提示你处理。</p><button type="button" className={button} disabled={busy} onClick={() => { setPage("select"); start() }}>补充授权</button></div> },
      ...(view?.connection_id ? [{ id: "remove", description: "清除连接凭据并停止接收消息", label: "移除连接并重新连接", danger: true, confirmation: { title: "确认移除当前飞书连接？", description: "此连接的凭据将被移除，消息接收和转发将停止，其他依赖此连接的助手也会受影响。历史消息与排查日志会保留，飞书后台应用不会删除。" }, run: () => removeConnection(view.connection_id!) }] : []),
      ...(detail.actions ?? []),
    ]
    return <ConnectorDetail key={waiting ? "waiting" : page === "select" ? "select" : "details"} title={detail.title} icon={detail.icon} account={view?.label || "连接后，助手可以帮你处理消息、日程和文档。"} connected={hasConnection && !waiting && page !== "select" && !view?.activation_pending} status={needsAttention ? "attention" : hasConnection ? "connected" : "disconnected"} statusLabel={view?.enabled === false && hasConnection ? "已停用" : undefined} busy={busy} actions={actions}
      noticeStorageKey={view && missingApp.length ? permissionNoticeKey(detail.name ?? "connector.builtin.feishu", view, missingApp) : undefined}
      noticeTitle={view?.enabled === false ? "已在此助手中停用" : missingApp.length ? `有 ${missingApp.length} 项权限需要管理员在飞书开通` : "有授权事项需要处理"}
      noticeCollapsedTitle={view?.enabled === false ? "已在此助手中停用" : missingApp.length ? `${missingApp.length} 项权限待管理员开通` : "有授权事项需要处理"}
      notice={hasConnection && needsAttention && !waiting ? (
        <>
          <p>{view?.error?.message || "不影响已开通的功能，用到相关操作时助手会提示你处理。"}</p>
          {view?.error?.next_action && <p>{view.error.next_action}</p>}
          {permissionActions}
          {missingApp.length > 0 && (
            <details className="text-xs opacity-70">
              <summary className="cursor-pointer">查看是哪些权限</summary>
              <ul className="mt-2 space-y-1">
                {missingApp.map(item => (
                  <li key={`${item.identity}:${item.scope}`} className="break-all">{item.name || item.scope}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : undefined}
      connection={<>{!view && <><output>{error || "正在读取飞书连接…"}</output>{error && <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>重新读取连接</button>}</>}{page === "select" && !waiting ? <div className="space-y-4 rounded-[20px] border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-5"><h3 className="text-base font-medium">连接飞书</h3>{authorizationContent}</div> : authorizationContent}</>}
      tabs={[{ id: "rules", label: "使用规则", content: detail.rules }, ...(bindDelivery ? [{ id: "push", label: "消息推送", content: <div className="settings-surface space-y-4 rounded-[22px] p-5" style={{ background: "var(--settings-surface, hsl(var(--muted)))" }}><div className="flex items-center justify-between gap-4"><div className="min-w-0"><p className="font-medium">向助手推送飞书消息</p><p className="mt-1 text-xs opacity-70">暂停后仍会接收并保存消息，只是不转给助手。</p></div><Switch aria-label="向助手推送" checked={subscription === "enabled"} disabled={busy} onCheckedChange={checked => void run(checked ? subscription === "paused" ? "resume" : "bind" : "pause")} className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full bg-[color-mix(in_srgb,currentColor_20%,transparent)] transition-colors after:absolute after:-inset-y-2 after:-inset-x-1 data-[state=checked]:bg-[var(--color-accent,hsl(var(--primary)))] disabled:opacity-50" thumbClassName="pointer-events-none block size-5 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-[22px]" /></div>{detail.pushFrequency}{detail.onOpenPush && <button type="button" className="block min-h-10 text-xs underline" onClick={detail.onOpenPush}>前往推送接口</button>}</div> }] : []), ...(detail.preferences ? [{ id: "preferences", label: "助手偏好", content: detail.preferences }] : [])]}>
      {notice && <output className="block text-xs">{notice}</output>}{error && <p role="alert">{error}</p>}
    </ConnectorDetail>
  }
  return <section aria-label="飞书授权" aria-busy={busy} className="space-y-5 py-3 text-left">
    <div><h3 className="text-lg font-medium">{page === "manage" ? "管理飞书连接" : page === "help" ? "连接帮助" : page === "select" ? "连接飞书" : "飞书"}</h3><p className="mt-1 text-xs opacity-70">按飞书官方推荐权限连接，具体开通结果由企业规则和本人授权决定。</p></div>
    {notice && <output className="block rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-3 text-sm">{notice}</output>}
    {error && <p role="alert" className="rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-3 text-sm">{error}</p>}
    {view?.error && <div role="alert" className="space-y-1 rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-3 text-sm"><p>{view.error.message}</p>{view.error.next_action && <p>{view.error.next_action}</p>}{!waiting && view.app_id && <div className="flex flex-wrap gap-3"><button type="button" className="text-xs underline" disabled={busy} onClick={() => view.error?.code === "AUTHORIZATION_IN_PROGRESS" ? start(authorizationCapabilities) : retryCurrent()}>{view.error.code === "AUTHORIZATION_IN_PROGRESS" ? "重新开始本次授权" : "重试当前授权"}</button><button type="button" className="text-xs underline" disabled={busy} onClick={finishExisting}>先使用已开通能力，其他稍后处理</button></div>}</div>}
    {view && !waiting && matchesRequestedAuthorization(view) && <ConnectorAuthorizationProgress result={view.authorization_result} onCheck={() => void run("check")} busy={busy} />}
    {view && !waiting && page !== "help" && <FeishuPermissionStatus permissions={view.permissions ?? []} template={view.permission_template} />}
    {!view && !error && <output className="block text-sm">正在读取飞书连接…</output>}
    {!view && error && <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>重新读取连接</button>}
    {authorizationContent}
    {view && !waiting && page === "connection" ? <>
      <div className="rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4">
        <p className="font-medium">
          {view.activation_pending === true ? "连接尚未完成"
            : view.enabled === false && view.app_id ? "已在此助手中停用"
            : active.length ? "飞书已可以使用" : "还有项目需要处理"}
          {view.label ? ` · ${view.label}` : ""}
        </p>
        <p className="mt-1 text-xs opacity-70">
          {view.activation_pending === true ? "完成授权后即可开始使用"
            : view.enabled === false ? "飞书授权与消息接收设置保留。" : "可以让助手处理已开通的飞书工作。"}
        </p>
      </div>
      {view.activation_pending === true && active.length > 0 && <button type="button" className={button} disabled={busy} onClick={finishExisting}>先使用已开通能力，其他稍后处理</button>}
      {pending.length > 0 && <div className="space-y-2 rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4 text-sm">
        <p>{pending.length} 项尚未完成，其他已开通能力继续保留。</p>
        <details className="text-xs">
          <summary className="cursor-pointer">查看未完成项目</summary>
          <div className="mt-2 max-h-60 space-y-2 overflow-y-auto">{pending.map(item => <p key={item.id}>{item.name}：{item.reason || item.next_action || statusLabels[item.status]}</p>)}</div>
        </details>
        {receptionNeedsTest && <p className="text-xs">接收权限已经生效，仍需向机器人发送测试消息以确认实际接收。</p>}
        {pendingPermissions.length > 0 && <button type="button" className="text-xs underline" disabled={busy} onClick={() => start(pendingPermissions.map(item => item.id))}>继续开通未完成的权限</button>}
        {failedUser.length > 0 && <button type="button" className="text-xs underline" disabled={busy} onClick={() => start(failedUser.map(item => item.id))}>仅补充未完成的本人授权</button>}
      </div>}
      <dl className="divide-y divide-[color-mix(in_srgb,currentColor_18%,transparent)] rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] px-4 text-sm"><div className="flex justify-between gap-3 py-4"><dt>发送消息</dt><dd>机器人身份</dd></div><div className="flex justify-between gap-3 py-4"><dt>接收飞书消息</dt><dd>{subscription === "enabled" ? "已接入助手" : subscription === "paused" ? "向助手推送已暂停" : "尚未接入助手"}</dd></div><div className="flex justify-between gap-3 py-4"><dt>已开通的工作能力</dt><dd>{categories.length} 类 · {active.length} 项操作</dd></div></dl>
      <div className="flex flex-wrap gap-2">{categories.map(name => <span key={name} className="rounded-md border border-[color-mix(in_srgb,currentColor_18%,transparent)] px-2 py-1 text-xs">{name}</span>)}</div>
      <details className="text-sm"><summary className="cursor-pointer">查看权限与能力状态</summary><FeishuCapabilitySelection capabilities={capabilities} permissions={view.permissions} operations={view.operations} domains={view.domains} selected={selected} onChange={setSelected} disabled={busy} /></details>
      <div className="flex flex-wrap gap-3 border-t border-[color-mix(in_srgb,currentColor_18%,transparent)] pt-4"><button type="button" className={`${button} bg-blue-600 text-white`} disabled={busy} onClick={() => void addCapabilities()}>{busy ? "正在检查…" : "补充授权"}</button><button type="button" className={button} disabled={busy} onClick={() => setPage("manage")}>管理连接</button></div>
    </> : view && page === "manage" ? <>
      {back}<div className="space-y-5 divide-y divide-[color-mix(in_srgb,currentColor_18%,transparent)] rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4 text-sm">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p>在此助手中使用飞书</p>
            <p className="mt-1 text-xs opacity-70">停用只影响此助手，飞书授权和消息接收保留。</p>
          </div>
          {view.enabled === false ? (
            <button type="button" className={button} disabled={busy}
              onClick={() => void run("finish", { capabilities: view.selected_capabilities ?? selected, enable: true })}>
              重新启用
            </button>
          ) : onDisable ? (
            <button type="button" className={button} disabled={busy} onClick={async () => {
              if (inFlight.current) return
              inFlight.current = true
              setBusy(true)
              try {
                await callbacks.current.onDisable?.()
                const value = await callbacks.current.read()
                if (live.current) accept(value)
                await changed()
              } catch {
                if (live.current) setError("停用未完成，请重试。")
              } finally {
                inFlight.current = false
                if (live.current) setBusy(false)
              }
            }}>
              停用此助手连接
            </button>
          ) : <span className="text-xs">已启用</span>}
        </div>
        <div className="space-y-2 pt-4">
          <p>向助手推送飞书消息</p>
          <p className="text-xs opacity-70">可以单独暂停推送，飞书授权和消息接收会保留。</p>
          {["enabled", "paused"].includes(subscription) && (
            <button type="button" className={button} disabled={busy}
              onClick={() => void run(subscription === "paused" ? "resume" : "pause")}>
              {subscription === "paused" ? "恢复向助手推送" : "暂停向助手推送"}
            </button>
          )}
          {bindDelivery && canReceive(view) && subscription !== "paused" && (
            <button type="button" className={button} disabled={busy} onClick={() => void run("bind")}>
              {subscription === "enabled" ? "更新助手接收地址" : "重新接入助手消息"}
            </button>
          )}
          {receptionNeedsTest && <p className="text-xs">接收权限已核验，事件订阅尚待测试。请向机器人发送测试消息后在连接帮助中查看记录。</p>}
        </div>
        <div className="pt-4"><p>{view.label || "飞书账号"}</p><p className="text-xs opacity-70">已开通能力与新增授权均受飞书应用可用范围和数据权限限制。</p><button type="button" className="mt-2 text-xs underline" disabled={busy} onClick={() => void addCapabilities()}>查看与添加工作能力</button></div>
      </div>
      {view.connection_id && <div className="space-y-3 rounded-xl border border-red-600/30 p-4 text-sm">
        <p className="font-medium">移除旧连接，重新开始</p>
        <p className="text-xs opacity-70">这会移除此连接的凭据并停止接收和转发消息，其他依赖此连接的助手也会受到影响。历史消息与排查日志保留，飞书后台应用不会删除。</p>
        <AlertDialog open={removingConnectionID !== null} onOpenChange={open => { if (!open) setRemovingConnectionID(null) }}>
          <AlertDialogTrigger asChild><button type="button" className={`${button} border-red-600/40 text-red-600`} disabled={busy} onClick={() => setRemovingConnectionID(view.connection_id ?? null)}>移除连接并重新连接</button></AlertDialogTrigger>
          <AlertDialogContent className="z-[60] w-[calc(100%_-_32px)] max-w-md p-5 sm:max-w-md" overlayClassName="z-[60] bg-black/40" style={{ backgroundColor: "var(--color-canvas, hsl(var(--popover, 0 0% 100%)))", color: "var(--color-copy, hsl(var(--foreground, 0 0% 10%)))" }}>
            <AlertDialogTitle>确认移除当前飞书连接？</AlertDialogTitle>
            <AlertDialogDescription>此连接的凭据将被移除，消息接收和转发将停止，其他依赖此连接的助手也会受影响。历史消息与排查日志会保留，飞书后台应用不会删除。移除后，由你再次点击“连接飞书”获取新二维码。</AlertDialogDescription>
            <div className="flex flex-wrap justify-end gap-3"><AlertDialogCancel asChild><button type="button" className={button}>取消</button></AlertDialogCancel><AlertDialogAction asChild><button type="button" className={`${button} border-red-600 bg-red-600 text-white`} onClick={() => { if (removingConnectionID) void removeConnection(removingConnectionID) }}>确认移除连接</button></AlertDialogAction></div>
          </AlertDialogContent>
        </AlertDialog>
      </div>}
    </> : view && page === "help" ? <>
      {back}{diagnosticContent}
    </> : null}
    {!waiting && page !== "help" && <button type="button" className="text-xs underline opacity-70" disabled={busy} onClick={() => setPage("help")}>遇到问题？</button>}
  </section>
}
