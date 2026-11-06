import { ConnectorDetail, type ConnectorDetailOptions, type ConnectorDetailAction } from "./ConnectorDetail"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { ConnectorRuntimeDiagnostics } from "./ConnectorRuntimeDiagnostics"
import { useEffect, useId, useRef, useState } from "react"
import type { ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions, ConnectorDiagnostics } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/components/button"
import { Badge } from "@blade-hq/ui/components/badge"
import { Input } from "@blade-hq/ui/components/input"
import { Label } from "@blade-hq/ui/components/label"
import { Separator } from "@blade-hq/ui/components/separator"
import { LoaderCircle } from "lucide-react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@blade-hq/ui/composites/alert-dialog"

export interface ManagedConnectionProps {
  detail?: ConnectorDetailOptions
  diagnostics?: () => Promise<ConnectorDiagnostics>
  read: () => Promise<ConnectorAuthorization>
  act: (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>
  onChanged: () => Promise<unknown>
  bindDelivery?: boolean
  onDisable?: () => Promise<unknown>
}
// Shared Input draws a 3px halo plus a bright border; inside PA cards a single soft border reads cleaner.
const field = "h-10 focus-visible:ring-1 focus-visible:ring-foreground/30 focus-visible:border-foreground/70"
const deliveryFailure = (reason?: string) => `邮箱已连接，接入助手消息未完成${reason ? `：${reason}` : "，可点击重试。"}`

export function ManagedConnection({ read, act, onChanged, bindDelivery, onDisable, detail, diagnostics }: ManagedConnectionProps) {
  const [view, setView] = useState<ConnectorAuthorization | null>(null)
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState("")
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [diagnosticView, setDiagnosticView] = useState<ConnectorDiagnostics | null>(null)
  const [editing, setEditing] = useState(false)
  const formId = useId()
  const callbacks = useRef({ read, act, onChanged, onDisable })
  callbacks.current = { read, act, onChanged, onDisable }
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    let cancelled = false
    callbacks.current.read().then(value => { if (!cancelled) { setView(value); setFailure(value.error?.message || "") } }).catch(() => { if (!cancelled) setFailure("连接状态暂不可用，请重试") }).finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true; alive.current = false }
  }, [])
  const perform = async (action: ConnectorAuthorizationAction | "disable" | "refresh") => {
    if (busy) return
    setBusy(true); setFailure("")
    try {
      let next: ConnectorAuthorization
      if (action === "disable") { await callbacks.current.onDisable?.(); next = await callbacks.current.read() }
      else if (action === "refresh") next = await callbacks.current.read()
      else next = await callbacks.current.act(action, {
        ...(view?.connection_id ? { expected_connection_id: view.connection_id } : {}),
        ...(action === "finish" ? { enable: true } : {}),
        ...(action === "credentials" ? { email: email.trim(), authorization_code: code } : {}),
      })
      if (!alive.current) return
      if (action === "bind" && next.error) { setFailure(deliveryFailure(next.error.message)); return }
      if (next.connection_id !== view?.connection_id) setDiagnosticView(null)
      setView(next)
      if (next.error) setFailure(next.error.message)
      else if (action === "credentials" && next.connected) {
        setEmail(""); setCode(""); setEditing(false)
        // credentials already enables the mailbox. Reconnecting creates a new
        // connection, so bind the returned ID rather than the previous view.
        if (bindDelivery && next.subscription_state !== "paused" && !next.delivery_bound) {
          try {
            const bound = await callbacks.current.act("bind", { expected_connection_id: next.connection_id })
            if (!alive.current) return
            if (bound.error) {
              setFailure(deliveryFailure(bound.error.message))
              return
            }
            setView(bound)
          } catch (error) {
            if (!alive.current) return
            setFailure(deliveryFailure(error instanceof Error ? error.message : undefined))
            // PA completes the task and closes this card onChanged. Keep the
            // partial success visible until the user can retry delivery.
            return
          }
        }
      }
      await callbacks.current.onChanged()
    } catch (error) { if (alive.current) setFailure(action === "bind" ? deliveryFailure(error instanceof Error ? error.message : undefined) : error instanceof Error ? error.message : "操作尚未完成，请检查连接后重试") }
    finally { if (alive.current) setBusy(false) }
  }
  const showForm = view && (!view.connected || editing)
  const brand = view?.provider === "netease-mail" ? "网易邮箱" : "QQ 邮箱"
  const paused = view?.subscription_state === "paused"
  const connectionForm = showForm && <form className="space-y-4" aria-label={`连接${brand}`} onSubmit={event => { event.preventDefault(); void perform("credentials") }}>
      <div className="space-y-2">
        <Label htmlFor={`${formId}-email`}>邮箱地址</Label>
        <Input className={field} id={`${formId}-email`} type="email" autoComplete="username" placeholder={view.provider === "netease-mail" ? "例如 name@163.com" : "例如 name@qq.com"} maxLength={254} required disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${formId}-code`}>授权码</Label>
        <Input className={field} id={`${formId}-code`} type="password" autoComplete="off" placeholder="填写邮箱提供的授权码" aria-describedby={`${formId}-help`} maxLength={256} required disabled={busy} value={code} onChange={event => setCode(event.target.value)} />
        <details id={`${formId}-help`} className="rounded-lg bg-[hsl(var(--muted)/0.5)] px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <summary className="min-h-8 cursor-pointer font-medium text-foreground">如何获取授权码</summary>
          <ol className="list-decimal space-y-1 pl-4">
            <li>在网页版{brand}中打开“设置”。</li>
            <li>{view.provider === "netease-mail" ? "进入“POP3/SMTP/IMAP”，开启 IMAP/SMTP 服务。" : "进入“账号”，开启 IMAP/SMTP 服务。"}</li>
            <li>按邮箱提示生成授权码，复制到上方。</li>
          </ol>
        </details>
      </div>
      <div className="space-y-2">
        <Button className="w-full" type="submit" disabled={busy || !email.trim() || !code.trim()}>{busy ? <><LoaderCircle className="animate-spin" />正在连接…</> : "连接邮箱"}</Button>
        {editing && <Button className="w-full" variant="ghost" type="button" disabled={busy} onClick={() => { setCode(""); setEditing(false); setFailure("") }}>取消</Button>}
      </div>
    </form>
  if (detail) {
    const actions: ConnectorDetailAction[] = [
      ...(view?.connected ? [{ id: "edit", description: "重新填写邮箱地址和授权码", label: "更换账号", confirmation: { title: "更换账号？", description: "将打开连接表单。保存新账号前，当前连接保持不变；更换后使用规则保留。" }, run: () => { setEmail(view.label || ""); setFailure(""); setEditing(true) } }] : []),
      { id: "check", description: "检查当前账号的连接状态", label: "重新核验", run: () => perform("check") },
      ...(view?.connected && onDisable ? [{ id: "disable", description: "只影响此助手，SW 中的授权和收消息保留", label: view.enabled ? "在此助手中停用" : "重新启用", confirmation: { title: view.enabled ? "在此助手中停用邮箱？" : "重新启用邮箱？", description: "此操作只影响助手使用邮箱，SuperWork 中的授权和消息接收保留。" }, run: () => perform(view.enabled ? "disable" : "finish") }] : []),
      { id: "diagnostics", description: "诊断信息和最近错误", label: "遇到问题？", run: async () => { if (view?.connection_id && diagnostics) { const next = await diagnostics(); if (alive.current) setDiagnosticView(next) } }, page: <div className="space-y-3"><p>账号：{view?.label || "尚未连接"}</p><p>排查编号：{view?.error?.trace_id || view?.trace_id || "暂无记录"}</p>{view?.error && <p>{view.error.message}</p>}{diagnosticView?.runtime && <ConnectorRuntimeDiagnostics runtime={diagnosticView.runtime} />}{diagnosticView?.audit_events.map((event,index) => <p key={event.id ?? index}>{event.message || "连接状态记录"}</p>)}{bindDelivery && view?.connected && !paused && <Button disabled={busy} onClick={() => void perform("bind")}>更新助手接收地址</Button>}</div> },
      { id: "help", description: "查看连接和使用说明", label: "使用帮助", page: <p>可以让助手搜索、阅读和整理邮件。发送邮件时会遵守你设置的使用规则。</p> },
      ...(view?.connection_id ? [{ id: "remove", description: "清除 SW 中的凭据并停止收消息", label: "移除邮箱连接", danger: true, confirmation: { title: "移除邮箱连接？", description: "移除后将停止接收和推送，并清除已保存的邮箱地址和授权码。已有消息和文件保留。其他依赖此连接的助手也会受影响。" }, run: () => perform("remove") }] : []),
      ...(detail.actions ?? []),
    ]
    return <div className="managed-mail-connection"><ConnectorDetail title={detail.title} icon={detail.icon} account={view?.label || "连接后，助手可以帮你处理邮件。"} connected={Boolean(view?.connected)} status={failure || view?.connected && !view.enabled ? "attention" : view?.connected ? "connected" : "disconnected"} statusLabel={view?.connected && !view.enabled ? "已停用" : undefined} busy={busy} actions={actions}
      connection={!view ? <output>{busy ? "正在读取邮箱状态…" : "连接状态暂不可用，请重新核验。"}</output> : !view.connected ? <div className="rounded-[20px] border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-5"><h3 className="mb-4 text-base font-medium">连接{brand}</h3>{connectionForm}</div> : undefined}
      noticeTitle="邮箱需要处理" notice={failure || (view?.connected && !view.enabled ? "已在此助手中停用，授权和消息接收仍然保留。" : undefined)}
      tabs={[{ id: "rules", label: "使用规则", content: detail.rules }, ...(bindDelivery ? [{ id: "push", label: "新邮件推送", content: <div className="space-y-4 rounded-xl bg-[hsl(var(--muted)/0.3)] p-4"><p>新邮件会推送给助手，由助手判断是否需要提醒你。</p><Button disabled={busy} onClick={() => void perform(paused ? "resume" : view?.delivery_bound ? "pause" : "bind")}>{paused ? "恢复推送" : view?.delivery_bound ? "暂停推送" : "接入助手消息"}</Button>{detail.pushFrequency}{detail.onOpenPush && <button type="button" className="block min-h-10 text-xs underline" onClick={detail.onOpenPush}>前往推送接口</button>}</div> }] : [])]} />
      <Dialog open={Boolean(editing && view?.connected)} onOpenChange={open => { if (!open && !busy) { setCode(""); setEditing(false) } }}><DialogContent aria-describedby={undefined} className="managed-mail-connection max-h-[85dvh] overflow-y-auto" onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onInteractOutside={event => { if (busy) event.preventDefault() }}><DialogTitle>更换邮箱账号</DialogTitle><p className="text-sm">保存后旧账号的连接会被替换，使用规则保留。</p>{failure && <p role="alert">{failure}</p>}{connectionForm}</DialogContent></Dialog>
    </div>
  }
  return <section aria-label="连接邮箱" aria-busy={busy} className="managed-mail-connection min-w-0 space-y-5 text-left text-sm text-foreground">
    {view ? <div className="flex items-center justify-between gap-3">
      <p className="min-w-0 break-all text-xs text-muted-foreground">{view.connected ? view.label : "连接后，助手可以帮你处理邮件。"}</p>
      <Badge className="shrink-0" variant={view.connected ? "secondary" : "outline"}>{paused ? "推送已暂停" : view.connected ? "已连接" : "未连接"}</Badge>
    </div> : busy && <output className="text-muted-foreground">正在读取邮箱状态…</output>}
    {failure && <p role="alert" className="break-words rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2.5 text-sm text-destructive">{failure}</p>}
    {connectionForm}
    {view?.connected && !editing && <>
      {!view.enabled && <div className="space-y-2 rounded-lg border border-border p-3">
        <p className="text-xs text-muted-foreground">邮箱已连接，启用后可在对话中使用。</p>
        <Button type="button" disabled={busy} onClick={() => { void perform("finish") }}>启用邮箱</Button>
      </div>}
      {bindDelivery && <div className="space-y-3 rounded-xl border border-border bg-[hsl(var(--muted)/0.3)] p-4" aria-label="助手消息">
        <div className="flex items-center justify-between gap-2">
          <h4 className="font-medium">助手消息</h4>
          <span className="text-xs text-muted-foreground">{paused ? "向助手推送已暂停" : view.delivery_bound ? "已接入助手消息" : "尚未接入"}</span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">新邮件会推送给助手，由助手判断是否需要提醒你</p>
        <Button className="w-full" variant={view.delivery_bound && !paused ? "outline" : "default"} type="button" disabled={busy} onClick={() => { void perform(paused ? "resume" : view.delivery_bound ? "pause" : "bind") }}>
          {busy && <LoaderCircle className="animate-spin" />}{paused ? "恢复推送" : view.delivery_bound ? "暂停推送" : "接入助手消息"}
        </Button>
      </div>}
    </>}
    {!editing && <div className="flex flex-wrap items-center justify-between gap-1 text-muted-foreground">
      {view?.connected && <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => { setEmail(view.label || ""); setFailure(""); setEditing(true) }}>重新连接邮箱</Button>}
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => { void perform("refresh") }}>刷新状态</Button>
      {onDisable && view?.enabled && <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => { void perform("disable") }}>停用此连接</Button>}
    </div>}
    {view?.connection_id && !editing && <div className="space-y-3">
      <Separator />
      <AlertDialog>
        <AlertDialogTrigger asChild><Button type="button" variant="destructive" size="sm" disabled={busy}>移除邮箱连接</Button></AlertDialogTrigger>
        <AlertDialogContent className="managed-mail-connection">
          <AlertDialogHeader>
            <AlertDialogTitle>移除邮箱连接？</AlertDialogTitle>
            <AlertDialogDescription>移除后将停止接收和推送，并清除已保存的邮箱地址和授权码。已有消息和文件保留。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel type="button">取消</AlertDialogCancel>
            <AlertDialogAction type="button" variant="destructive" onClick={() => { void perform("remove") }}>确认移除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>}
  </section>
}
