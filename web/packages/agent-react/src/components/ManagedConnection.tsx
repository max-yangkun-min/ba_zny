import { useEffect, useId, useRef, useState } from "react"
import type { ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/components/button"
import { Badge } from "@blade-hq/ui/components/badge"
import { Input } from "@blade-hq/ui/components/input"
import { Label } from "@blade-hq/ui/components/label"
import { Separator } from "@blade-hq/ui/components/separator"
import { LoaderCircle } from "lucide-react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@blade-hq/ui/composites/alert-dialog"

export interface ManagedConnectionProps {
  read: () => Promise<ConnectorAuthorization>
  act: (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>
  onChanged: () => Promise<unknown>
  bindDelivery?: boolean
  onDisable?: () => Promise<unknown>
}
// Shared Input draws a 3px halo plus a bright border; inside PA cards a single soft border reads cleaner.
const field = "h-10 focus-visible:ring-1 focus-visible:ring-foreground/30 focus-visible:border-foreground/70"
const deliveryFailure = (reason?: string) => `邮箱已连接，接入助手消息未完成${reason ? `：${reason}` : "，可点击重试。"}`

export function ManagedConnection({ read, act, onChanged, bindDelivery, onDisable }: ManagedConnectionProps) {
  const [view, setView] = useState<ConnectorAuthorization | null>(null)
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState("")
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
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
  return <section aria-label="连接邮箱" aria-busy={busy} className="managed-mail-connection min-w-0 space-y-5 text-left text-sm text-foreground">
    {view ? <div className="flex items-center justify-between gap-3">
      <p className="min-w-0 break-all text-xs text-muted-foreground">{view.connected ? view.label : "连接后，助手可以帮你处理邮件。"}</p>
      <Badge className="shrink-0" variant={view.connected ? "secondary" : "outline"}>{paused ? "推送已暂停" : view.connected ? "已连接" : "未连接"}</Badge>
    </div> : busy && <output className="text-muted-foreground">正在读取邮箱状态…</output>}
    {failure && <p role="alert" className="break-words rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2.5 text-sm text-destructive">{failure}</p>}
    {showForm && <form className="space-y-4" aria-label={`连接${brand}`} onSubmit={event => { event.preventDefault(); void perform("credentials") }}>
      <div className="space-y-2">
        <Label htmlFor={`${formId}-email`}>邮箱地址</Label>
        <Input className={field} id={`${formId}-email`} type="email" autoComplete="username" placeholder={view.provider === "netease-mail" ? "例如 name@163.com" : "例如 name@qq.com"} maxLength={254} required disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${formId}-code`}>授权码</Label>
        <Input className={field} id={`${formId}-code`} type="password" autoComplete="off" placeholder="填写邮箱提供的授权码" aria-describedby={`${formId}-help`} maxLength={256} required disabled={busy} value={code} onChange={event => setCode(event.target.value)} />
        <div id={`${formId}-help`} className="rounded-lg bg-muted/50 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <p className="mb-1 font-medium text-foreground">如何获取授权码</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>在网页版{brand}中打开“设置”。</li>
            <li>{view.provider === "netease-mail" ? "进入“POP3/SMTP/IMAP”，开启 IMAP/SMTP 服务。" : "进入“账号”，开启 IMAP/SMTP 服务。"}</li>
            <li>按邮箱提示生成授权码，复制到上方。</li>
          </ol>
        </div>
      </div>
      <div className="space-y-2">
        <Button className="w-full" type="submit" disabled={busy || !email.trim() || !code.trim()}>{busy ? <><LoaderCircle className="animate-spin" />正在连接…</> : "连接邮箱"}</Button>
        {editing && <Button className="w-full" variant="ghost" type="button" disabled={busy} onClick={() => { setCode(""); setEditing(false); setFailure("") }}>取消</Button>}
      </div>
    </form>}
    {view?.connected && !editing && <>
      {!view.enabled && <div className="space-y-2 rounded-lg border border-border p-3">
        <p className="text-xs text-muted-foreground">邮箱已连接，启用后可在对话中使用。</p>
        <Button type="button" disabled={busy} onClick={() => { void perform("finish") }}>启用邮箱</Button>
      </div>}
      {bindDelivery && <div className="space-y-3 rounded-xl border border-border bg-muted/30 p-4" aria-label="助手消息">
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
