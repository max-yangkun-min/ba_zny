import { useBladeClient, useAuthStore } from "@/agent"
import type { AccountConnector } from "@blade-hq/agent-client/internal"
import { AccountConnectors } from "@blade-hq/agent-react/internal"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@blade-hq/ui/composites/dropdown-menu"
import { ChevronDown, Link2, Loader2, MessageSquarePlus, Plus, RefreshCw, Search, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { startConnectorConversation } from "@/lib/connector-conversation"

const inputClass = "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary"
const buttonClass = "inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"

export function ConnectorsPage() {
 const isAdmin = useAuthStore(state => Boolean(state.user?.is_admin))
  const client = useBladeClient()
  const [, navigate] = useLocation()
  const [query, setQuery] = useState("")
  const [revision, setRevision] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialog, setDialog] = useState<AccountConnector | "new" | null>(null)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const startConversation = async (connector?: AccountConnector) => {
    setOpening(true); setMenuOpen(false); setError(null)
    try {
      const accepted = await startConnectorConversation(connector, (sessionId) => {
        navigate(`/sol/connector_generate/sess/${encodeURIComponent(sessionId)}`)
      })
      if (!accepted) toast.error("引导消息未发出，请在对话中输入创建需求重试")
    } catch { toast.error("创建引导未完成，请重试"); setError("创建引导未完成，请重试") }
    finally { setOpening(false) }
  }
  return <main className="h-full min-w-0 flex-1 overflow-y-auto bg-background text-foreground">
    <div className="mx-auto max-w-6xl px-5 py-8 sm:px-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div><div className="mb-2 flex items-center gap-2 text-xs font-medium text-primary"><Link2 size={18} />应用与服务</div><h1 className="text-2xl font-semibold">连接器</h1><p className="mt-2 text-sm text-muted-foreground">连接你使用的业务系统，完成认证后即可在对话中使用。</p></div>
        <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild><button type="button" disabled={opening} className={buttonClass} onPointerEnter={(event) => { if (event.pointerType === "mouse") setMenuOpen(true) }}>{opening ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}新建<ChevronDown size={14} /></button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72" onPointerLeave={(event) => { if (event.pointerType === "mouse") setMenuOpen(false) }}>
            <DropdownMenuItem onSelect={() => void startConversation()}><MessageSquarePlus size={16} /><span>通过对话创建<span className="block text-xs text-muted-foreground">描述需求，让助手生成连接器</span></span></DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setDialog("new")}><Link2 size={16} /><span>填写已有链接<span className="block text-xs text-muted-foreground">已有服务连接地址，直接接入</span></span></DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      {error ? <p role="alert" className="mt-4 text-sm text-destructive">{error}</p> : null}
      <div className="my-6 flex items-center gap-3"><label className="flex max-w-md flex-1 items-center gap-2 rounded-lg border border-border px-3 py-2 text-muted-foreground"><Search size={16} /><input aria-label="搜索连接器" placeholder="搜索连接器" value={query} onChange={(event) => setQuery(event.target.value)} className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none" /></label><button type="button" aria-label="刷新连接器" title="刷新连接器" onClick={() => setRevision((value) => value + 1)} className="rounded-lg border border-border p-2 text-muted-foreground hover:bg-accent"><RefreshCw size={16} /></button></div>
      {isAdmin ? <FallbackEmailSettings onSaved={() => setRevision(value => value + 1)} /> : null}
      <AccountConnectors key={revision} client={client} query={query} catalog manage onEdit={setDialog} />
    </div>
    {dialog ? <ConnectorDialog connector={dialog === "new" ? null : dialog} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); setRevision((value) => value + 1) }} onConversation={(connector) => { setDialog(null); void startConversation(connector) }} /> : null}
  </main>
}

function ConnectorDialog({ connector, onClose, onSaved, onConversation }: { connector: AccountConnector | null; onClose: () => void; onSaved: () => void; onConversation: (connector: AccountConnector) => void }) {
  const client = useBladeClient()
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(connector?.display_name ?? "")
  const [description, setDescription] = useState(connector?.description ?? "")
  const [url, setUrl] = useState<string | null>(connector ? null : "")
  const [token, setToken] = useState("")
  const [originalUrl, setOriginalUrl] = useState<string | null>(connector ? null : "")
  const [loading, setLoading] = useState(Boolean(connector))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close() }, [])
  useEffect(() => {
    if (!connector) return
    const abort = new AbortController()
    client.connectors.read(connector.name, { signal: abort.signal }).then((view) => { if (!abort.signal.aborted) { setUrl(view.url ?? null); setOriginalUrl(view.url ?? null); setLoading(false) } }).catch(() => { if (!abort.signal.aborted) setError("读取失败，请关闭后重试") })
    return () => abort.abort()
  }, [client, connector])
  const save = async () => {
    setBusy(true); setError(null)
    try {
      const draft = { display_name: name.trim(), description: description.trim(), ...(url !== null && (!connector || url.trim() !== originalUrl?.trim()) ? { url: url.trim() } : {}), ...(token ? { bearer_token: token } : {}) }
      if (connector) await client.connectors.update(connector.name, draft)
      else await client.connectors.create({ ...draft, url: url?.trim() ?? "" })
      setToken(""); onSaved()
    } catch { setError("保存未完成，请检查服务地址、访问密钥和部署网络权限后重试") }
    finally { setBusy(false) }
  }
  return <dialog ref={dialog} aria-label={connector ? "编辑连接器" : "填写已有链接"} onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }} className="fixed inset-0 m-auto max-h-[90vh] w-[min(520px,calc(100%_-_32px))] overflow-y-auto rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl backdrop:bg-black/45">
    <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">{connector ? "编辑连接器" : "填写已有链接"}</h2><button type="button" aria-label="关闭" disabled={busy} onClick={onClose} className="rounded p-1 hover:bg-accent"><X size={18} /></button></div>
    <form className="mt-5 space-y-4" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <label className="block space-y-1.5 text-sm"><span>名称</span><input required maxLength={80} className={inputClass} value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客户管理系统" /></label>
      <label className="block space-y-1.5 text-sm"><span>说明</span><textarea className={inputClass} maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这个连接器可以帮你做什么" /></label>
      {url !== null ? <><label className="block space-y-1.5 text-sm"><span>服务连接地址</span><input required type="url" className={inputClass} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/mcp" /></label><label className="block space-y-1.5 text-sm"><span>访问密钥（可选）</span><input type="password" autoComplete="off" className={inputClass} value={token} onChange={(event) => setToken(event.target.value)} placeholder={connector ? (url?.trim() !== originalUrl?.trim() ? "新服务的密钥，无需密钥可留空" : "留空保留原密钥") : "由服务提供方提供，无需密钥可留空"} /></label><p className="text-xs text-muted-foreground">新建或更换地址时会验证服务。更换地址不会沿用原密钥；无需密钥的服务可以留空。保存后点击卡片上的「连接」完成认证。</p><details className="text-xs text-muted-foreground"><summary className="cursor-pointer">支持哪些服务链接？</summary><p className="mt-1">使用服务提供方的 Streamable HTTP MCP 接入地址，通常以 /mcp 结尾。</p></details></> : connector && !loading ? <button type="button" className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-background px-4 py-3 text-sm font-medium transition-colors hover:bg-accent" onClick={() => onConversation(connector)}><MessageSquarePlus size={16} aria-hidden="true" />通过对话修改连接器功能</button> : null}
      {connector ? <p className="text-xs text-muted-foreground">修改后需要重新连接。</p> : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="flex justify-end gap-3"><button type="button" disabled={busy} onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm">取消</button><button type="submit" disabled={busy || loading || !name.trim()} className={buttonClass}>{busy ? "正在验证并保存…" : "保存连接器"}</button></div>
    </form>
  </dialog>
}

type FallbackEmailConfig = { enabled: boolean; key_configured: boolean }

function FallbackEmailSettings({ onSaved }: { onSaved: () => void }) {
  const client = useBladeClient()
  const [config, setConfig] = useState<FallbackEmailConfig | null>(null)
  const [key, setKey] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    void client.json<FallbackEmailConfig>("GET", "/api/admin/fallback-email")
      .then(value => { if (active) setConfig(value) })
      .catch(() => { if (active) setError("平台邮箱设置暂不可用") })
    return () => { active = false }
  }, [client])
  return <details className="mb-6 rounded-lg border border-border p-4">
    <summary className="cursor-pointer text-sm font-medium">平台邮箱 · 管理员设置</summary>
    <p className="my-3 text-sm text-muted-foreground">没有可用本人邮箱时，用户可连接平台邮箱发信。关闭后不会在连接器列表中展示。</p>
    {config ? <form className="space-y-3" onSubmit={async event => {
      event.preventDefault()
      setBusy(true)
      setError("")
      try {
        const value = await client.json<FallbackEmailConfig>("PUT", "/api/admin/fallback-email", {
          enabled: config.enabled, ...(key.trim() ? { api_key: key.trim() } : {}),
        })
        setConfig(value)
        setKey("")
        onSaved()
      } catch { setError("保存失败，请检查服务密钥后重试") }
      finally { setBusy(false) }
    }}>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={config.enabled} disabled={busy} onChange={event => setConfig({ ...config, enabled: event.target.checked })} />启用平台邮箱</label>
      <label className="block text-sm">邮件服务密钥<input type="password" autoComplete="new-password" value={key} disabled={busy} placeholder={config.key_configured ? "已配置，留空保留" : "填写 Resend 服务密钥"} onChange={event => setKey(event.target.value)} className={inputClass} /></label>
      <button type="submit" disabled={busy} className={buttonClass}>{busy ? "正在保存…" : "保存"}</button>
    </form> : <output className="text-sm">正在读取…</output>}
    {error ? <p role="alert" className="mt-3 text-sm text-destructive">{error}</p> : null}
  </details>
}
