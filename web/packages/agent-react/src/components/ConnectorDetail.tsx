import { useEffect, useId, useState, type ReactNode } from "react"
import { ArrowLeft, MoreHorizontal } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@blade-hq/ui/composites/dropdown-menu"
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@blade-hq/ui/composites/alert-dialog"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"

export interface ConnectorDetailAction {
  id: string
  label: string
  description?: string
  danger?: boolean
  disabled?: boolean
  run?: () => unknown
  confirmation?: { title: string; description: string }
  page?: ReactNode
}

/** Product data and navigation belong to the host; presentation belongs to the SDK. */
export interface ConnectorDetailOptions {
  title: string
  name?: string
  icon?: ReactNode
  rules?: ReactNode
  preferences?: ReactNode
  pushFrequency?: ReactNode
  onOpenPush?: () => void
  actions?: ConnectorDetailAction[]
}

function readNoticeOpen(key?: string): boolean {
  try { return !key || typeof localStorage === "undefined" || localStorage.getItem(key) !== "collapsed" }
  catch { return true }
}

export function ConnectorDetail({ title, icon, account, status, statusLabel, connected, busy = false, actions = [], notice, noticeTitle, noticeCollapsedTitle, noticeStorageKey, connection, tabs = [], children }: {
  title: string
  icon?: ReactNode
  account?: string
  status: "connected" | "attention" | "disconnected"
  statusLabel?: string
  connected: boolean
  busy?: boolean
  actions?: ConnectorDetailAction[]
  notice?: ReactNode
  noticeTitle?: string
  noticeCollapsedTitle?: string
  noticeStorageKey?: string
  connection?: ReactNode
  tabs?: Array<{ id: string; label: string; content: ReactNode }>
  children?: ReactNode
}) {
  const menuId = useId()
  const [noticeOpen, setNoticeOpen] = useState(() => readNoticeOpen(noticeStorageKey))
  useEffect(() => { setNoticeOpen(readNoticeOpen(noticeStorageKey)) }, [noticeStorageKey])
  function changeNoticeOpen(open: boolean) {
    setNoticeOpen(open)
    try { if (noticeStorageKey && typeof localStorage !== "undefined") localStorage.setItem(noticeStorageKey, open ? "open" : "collapsed") }
    catch { /* Storage may be unavailable; keep the in-memory interaction. */ }
  }
  const [page, setPage] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConnectorDetailAction | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState("")
  const [feedback, setFeedback] = useState("")
  const activePage = actions.find(action => action.id === page)
  useEffect(() => { if (!connected) setPage(null) }, [connected])
  const locked = busy || pending
  async function execute(action: ConnectorDetailAction) {
    if (locked) return
    setPending(true); setFailure(""); setFeedback("")
    try { await action.run?.(); setConfirm(null); if (["check", "verify"].includes(action.id)) setFeedback("核验完成，请查看当前连接状态。") }
    catch { setFailure("操作未完成，请重试。") }
    finally { setPending(false) }
  }
  const surface = { background: "var(--settings-surface, hsl(var(--muted)))" }
  const foreground = { color: "var(--color-copy, hsl(var(--foreground)))" }
  return <section className="connector-detail min-w-0 space-y-4 text-left text-sm" style={foreground} aria-label={`${title}详情`} aria-busy={locked}>
    <header className="flex min-w-0 items-center gap-3 rounded-[22px] p-4 sm:px-5" style={surface}>
      <span className="shrink-0" aria-hidden="true">{icon ?? <span className="grid size-11 place-items-center rounded-xl bg-background text-lg">{title.slice(0, 1)}</span>}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><h2 className="text-base font-semibold">{title}</h2><span className="inline-flex items-center gap-1.5 text-xs" style={{ color: status === "connected" ? "var(--settings-success, #2f8f62)" : status === "attention" ? "var(--settings-warn, #a8671c)" : undefined }}><span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{statusLabel ?? { connected: "已连接", attention: "需要处理", disconnected: "未连接" }[status]}</span></div>
        {account && <p className="mt-1 truncate text-xs opacity-70" title={account}>{account}</p>}
      </div>
      {actions.length > 0 && <DropdownMenu><DropdownMenuTrigger asChild><button type="button" aria-label="更多操作" disabled={locked} className="grid size-10 shrink-0 place-items-center rounded-full hover:bg-black/5 focus-visible:outline-2 disabled:opacity-50"><MoreHorizontal size={20} /></button></DropdownMenuTrigger>
        <DropdownMenuContent data-connector-overlay align="end" className="w-max min-w-56 max-w-[calc(100vw-2rem)]" style={{ ...foreground, background: "var(--color-panel, hsl(var(--popover)))" }}>
          {actions.map(action => <DropdownMenuItem key={action.id} disabled={action.disabled || locked} aria-label={action.label} aria-describedby={action.description ? `${menuId}-${action.id}` : undefined} className={`flex-col items-start gap-0.5 py-2 ${action.danger ? "text-destructive" : ""}`} onSelect={() => {
            setFailure("")
            if (action.page !== undefined) { setPage(action.id); void execute(action) }
            else if (action.confirmation) setConfirm(action)
            else void execute(action)
          }}><span>{action.label}</span>{action.description && <small id={`${menuId}-${action.id}`} className="max-w-72 whitespace-normal text-xs font-normal opacity-60">{action.description}</small>}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>}
    </header>
    {failure && <p role="alert">{failure}</p>}
    {children}
    {activePage?.page !== undefined ? <div className="space-y-4"><button type="button" className="inline-flex min-h-10 items-center gap-2 text-xs opacity-70" onClick={() => setPage(null)}><ArrowLeft size={16} />返回{title}</button><h3 className="text-base font-medium">{activePage.label}</h3>{activePage.page}</div> : <>
      {notice && <Collapsible open={noticeOpen} onOpenChange={changeNoticeOpen} className={noticeOpen ? "rounded-[18px] border p-4" : "rounded-md"} style={{ borderColor: "color-mix(in srgb, var(--settings-warn, #b7791f) 40%, transparent)", background: "color-mix(in srgb, var(--settings-warn, #b7791f) 7%, transparent)" }}>
        {noticeOpen ? <div className="flex items-start justify-between gap-3">
          <strong className="py-2 font-semibold" style={{ color: "var(--settings-warn, #b7791f)" }}>{noticeTitle || "有事项需要处理"}</strong>
          <CollapsibleTrigger className="min-h-10 shrink-0 text-xs opacity-70">收起</CollapsibleTrigger>
        </div> : <CollapsibleTrigger className="flex h-7 w-full items-center justify-between gap-3 px-3 py-1 text-left text-xs leading-5">
          <span className="flex min-w-0 items-center gap-2" style={{ color: "var(--settings-warn, #b7791f)" }}><span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" /><span className="truncate">{noticeCollapsedTitle || noticeTitle || "有事项需要处理"}</span></span>
          <span className="shrink-0 opacity-70">展开 ›</span>
        </CollapsibleTrigger>}
        <CollapsibleContent className="space-y-3 pt-1">{notice}</CollapsibleContent>
      </Collapsible>}
      {connection}
      {connected && (tabs.length > 1 ? <Tabs defaultValue={tabs[0].id} className="min-w-0"><TabsList className="mb-4 flex gap-1 overflow-x-auto rounded-full p-1" style={surface} aria-label="连接器设置">{tabs.map(tab => <TabsTrigger key={tab.id} value={tab.id} className="min-h-10 min-w-0 flex-1 shrink-0 whitespace-nowrap rounded-full px-3 text-sm opacity-60 data-[state=active]:bg-[var(--settings-input,hsl(var(--background)))] data-[state=active]:font-medium data-[state=active]:opacity-100">{tab.label}</TabsTrigger>)}</TabsList>{tabs.map(tab => <TabsContent key={tab.id} value={tab.id}>{tab.content}</TabsContent>)}</Tabs> : tabs[0]?.content)}
    </>}
    {feedback && <output className="block text-xs opacity-70">{feedback}</output>}
    <AlertDialog open={confirm !== null} onOpenChange={open => { if (!open && !pending) setConfirm(null) }}>
      <AlertDialogContent data-connector-overlay className="max-w-md" style={{ ...foreground, background: "var(--color-panel, hsl(var(--popover)))" }} onEscapeKeyDown={event => { if (pending) event.preventDefault() }}>
        <AlertDialogTitle>{confirm?.confirmation?.title}</AlertDialogTitle><AlertDialogDescription>{confirm?.confirmation?.description}</AlertDialogDescription>
        {failure && <p role="alert">{failure}</p>}
        <div className="flex justify-end gap-3"><button type="button" className="min-h-10 rounded-lg border px-4" disabled={pending} onClick={() => setConfirm(null)}>取消</button><button type="button" className="min-h-10 rounded-lg border px-4" disabled={pending} onClick={() => { if (confirm) void execute(confirm) }}>{pending ? "正在处理…" : confirm?.label}</button></div>
      </AlertDialogContent>
    </AlertDialog>
  </section>
}
