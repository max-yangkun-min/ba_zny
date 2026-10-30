import { useEffect, useRef, useState } from "react"
import type { ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions } from "@blade-hq/agent-client"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@blade-hq/ui/composites/alert-dialog"

// 仅校验已认证服务端 View 的连接页面；不接受用户输入，也不改变飞书二维码白名单。
export function managedAuthorizationURL(view: ConnectorAuthorization | null): string | null {
  if (!view?.authorization_url || !view.connection_id) return null
  try {
    const url = new URL(view.authorization_url)
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === `/connections/${encodeURIComponent(view.connection_id)}/authorize` ? url.href : null
  } catch { return null }
}

export interface ManagedConnectionProps {
  read: () => Promise<ConnectorAuthorization>
  act: (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => Promise<ConnectorAuthorization>
  onChanged: () => Promise<unknown>
  bindDelivery?: boolean
  onDisable?: () => Promise<unknown>
}
const button = "rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] px-3 py-2 text-sm disabled:opacity-50"

export function ManagedConnection({ read, act, onChanged, bindDelivery, onDisable }: ManagedConnectionProps) {
  const [view, setView] = useState<ConnectorAuthorization | null>(null)
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState("")
  const callbacks = useRef({ read, act, onChanged, onDisable })
  callbacks.current = { read, act, onChanged, onDisable }
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    let cancelled = false
    callbacks.current.read().then(value => { if (!cancelled) setView(value) }).catch(() => { if (!cancelled) setFailure("连接状态暂不可用，请重试") }).finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true; alive.current = false }
  }, [])
  const perform = async (action: ConnectorAuthorizationAction | "disable" | "refresh") => {
    setBusy(true); setFailure("")
    try {
      let next: ConnectorAuthorization
      if (action === "disable") { await callbacks.current.onDisable?.(); next = await callbacks.current.read() }
      else if (action === "refresh") next = await callbacks.current.read()
      else next = await callbacks.current.act(action, {
        ...(view?.connection_id ? { expected_connection_id: view.connection_id } : {}),
        ...(action === "finish" ? { enable: true } : {}),
      })
      if (!alive.current) return
      setView(next)
      if (next.error) setFailure(next.error.message)
      await callbacks.current.onChanged()
    } catch { if (alive.current) setFailure("操作尚未完成，请检查连接后重试") }
    finally { if (alive.current) setBusy(false) }
  }
  const url = managedAuthorizationURL(view)
  return <section aria-label="连接邮箱" className="space-y-3 text-sm">
    <p>{view?.label || "在 SuperWork 页面连接邮箱，完成后返回核验。"}</p>
    <p>{view?.enabled && view.connected ? "邮箱已连接，可在对话中使用。" : "邮箱尚未启用。"}</p>
    {failure && <p role="alert">{failure}</p>}
    <div className="flex flex-wrap gap-2">
      {!view?.connection_id && <button type="button" className={button} disabled={busy} onClick={() => { void perform("authorize") }}>连接邮箱</button>}
      {url && <a className={button} href={url} target="_blank" rel="noopener noreferrer">前往连接邮箱</a>}
      {view?.authorization_url && !url && <p role="alert">连接页面地址无效，请联系管理员检查。</p>}
      {view?.connection_id && <button type="button" className={button} disabled={busy} onClick={() => { void perform("finish") }}>返回后核验</button>}
      <button type="button" className={button} disabled={busy} onClick={() => { void perform("refresh") }}>{busy ? "正在处理…" : "刷新状态"}</button>
      {bindDelivery && view?.connected && <>
        <span>{view.subscription_state === "paused" ? "向助手推送已暂停" : view.delivery_bound ? "已接入助手消息" : "尚未接入助手消息"}</span>
        {!view.delivery_bound && view.subscription_state !== "paused" && <button type="button" className={button} disabled={busy} onClick={() => { void perform("bind") }}>接入助手消息</button>}
        {(view.delivery_bound || view.subscription_state === "paused") && <button type="button" className={button} disabled={busy} onClick={() => { void perform(view.subscription_state === "paused" ? "resume" : "pause") }}>{view.subscription_state === "paused" ? "恢复推送" : "暂停推送"}</button>}
      </>}
      {onDisable && view?.enabled && <button type="button" className={button} disabled={busy} onClick={() => { void perform("disable") }}>停用此连接</button>}
      {view?.connection_id && <AlertDialog><AlertDialogTrigger asChild><button type="button" className={button} disabled={busy}>移除邮箱连接</button></AlertDialogTrigger><AlertDialogContent><AlertDialogTitle>移除邮箱连接？</AlertDialogTitle><AlertDialogDescription>移除后将停止接收和推送，并清除 SuperWork 保存的邮箱凭据。已有消息和文件保留。</AlertDialogDescription><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => { void perform("remove") }}>确认移除</AlertDialogAction></AlertDialogContent></AlertDialog>}
    </div>
  </section>
}
