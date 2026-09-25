import {
  canCancelQueuedMessage,
  canDeliverQueuedMessage,
  canEditQueuedMessage,
  type QueuedMessage,
  queuePauseReasonLabel,
  queuedMessageStatusLabel,
  type SessionQueueSnapshot,
} from "@blade-hq/agent-client/internal"
import { ChevronDown, CircleAlert, Loader2, Menu, PauseCircle, Pencil, Send, Trash2 } from "lucide-react"
import { useContext, useLayoutEffect, useRef, useState, type JSX } from "react"
import { cn } from "../lib/utils"
import { QueuePanelAdjacencyContext } from "./queue-panel-adjacency"

export interface SessionQueuePanelProps {
  snapshot: SessionQueueSnapshot
  /** 当前是否有可接收补充的运行任务（决定「立刻发送」是否可用） */
  canDeliver: boolean
  /** 正在等服务端确认的条目 id：禁用该条目的操作，避免重复提交 */
  pendingItemId?: string | null
  /** 冲突/失败提示，例如「该消息已开始执行」；展示在面板顶部 */
  notice?: string | null
  onResume: () => void
  onCancel: (item: QueuedMessage) => void
  onEdit: (item: QueuedMessage, content: string) => boolean | undefined | Promise<boolean>
  onRequeue?: (content: string) => Promise<boolean>
  onMove: (item: QueuedMessage, delta: -1 | 1) => void
  onReorder: (orderedIds: string[]) => void
  onDeliver: (item: QueuedMessage) => void
  /**
   * 队列内容与外层留白的宽度类，要和下面输入框用同一个值。
   *
   * 队列卡片是"比输入框窄一圈、露在它上方"的形态，所以这里的宽度必须跟着
   * 输入框走：输入框宽度由调用方决定（内置 Web 默认 max-w-3xl，软件工厂用
   * `max-w-[748px]!` 覆盖，SDK 侧是 max-w-[748px]）。写死一个值的话，两种
   * 布局里总有一种对不齐——之前写死 max-w-[748px] 且外层 px-4，而输入框
   * 外层是 px-5，软件工厂恰好都是 748 看着还行，普通聊天里输入框是 768，
   * 队列连缩进一起窄了 22px。
   */
  contentWidthClassName?: string
  /** 根节点附加类。宿主用它在根上重设 `--blade-chat-queue-gutter`（或别的变量）。 */
  rootClassName?: string
  /**
   * 面板占位状态变化时回调（true = 正在占位）。
   *
   * 面板有本地 `editing` 状态：用户编辑到一半、那条等待消息被服务端拿走后，
   * 面板仍要留在原地保住没保存的正文（见 `detachedEdit`）。这时 `items` 是空的，
   * 光凭 snapshot 判不出面板还在，宿主就会把输入框上两角恢复成圆角、接缝上露出
   * 尖角。让面板自己上报，宿主不必也无法复刻这个判据。
   */
  onVisibleChange?: (visible: boolean) => void
  /**
   * 面板是否真的紧贴下面的输入框。
   *
   * 中间夹着别的内容时（MCP 暂存内容、内置 Web 的 `composerBanner`）两者并不
   * 相接，这时面板下两角也要圆起来——直角是"被下面的输入框接住"的表示，露出
   * 直角却下面空着一块，看起来像被削掉一角。
   *
   * 不传时读 context（见 `QueuePanelAdjacencyContext`）：面板通常由宿主创建、
   * 挂进 `ChatSurface`，而"中间有没有内容"是 `ChatSurface` 内部的 state，
   * 宿主拿不到。内置 Web 自己管布局，直接把值传进来即可。
   */
  mergesWithInputBelow?: boolean
}

/** 队列卡片相对输入框两侧各缩进多少。 */
const QUEUE_INSET_CLASS = "mx-3"

/**
 * 队列面板此刻会不会占位。
 *
 * 输入框要据此把自己的上两角改成直角：队列贴在它上方、而且比它窄一圈，
 * 输入框上角若还是 22px 圆弧，那两段弧会从队列两侧露出来，形成两个尖角。
 *
 * 抽成一个函数而不是两边各判一次，是为了让"面板可见"和"输入框顶角改直角"
 * 永远同步——这正是仓库里反复出现的"改了一个入口漏了另一个"。
 * 传入的 `editing` 是面板自己的本地编辑态，默认 false。
 */
export function isQueuePanelVisible(
  snapshot: Pick<SessionQueueSnapshot, "items" | "paused">,
  notice: string | null | undefined,
  editing = false,
): boolean {
  return snapshot.items.length > 0 || snapshot.paused || Boolean(notice) || editing
}

/**
 * 调用方不传宽度时的兜底：跟 SDK 输入框的 max-w-[748px] 对齐。
 *
 * 这里只兜底 SDK 场景；内置 Web 会把自己输入框的宽度显式传进来（默认
 * max-w-3xl、软件工厂 max-w-[748px]!），这样两种布局都不会错位。
 */
const DEFAULT_CONTENT_WIDTH_CLASS = "max-w-[748px]"

const ICON_BUTTON =
  "flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"

const LABEL_BUTTON =
  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"

/**
 * 会话消息队列面板：输入框上方的「待执行 · N」区域。
 *
 * 一行一条：左边三条横向的拖动手柄、中间单行截断的正文、右边 hover 才出现的操作
 * （立刻发送 / 编辑 / 删除）。顺序靠拖动整行调整，手柄上也能用 Alt+↑/↓ 调（键盘
 * 可达性不能因为去掉上下箭头按钮就没了）。
 *
 * 纯展示组件，不持有会话状态；能否编辑/删除/补充全部用 agent-client 的判定函数，
 * 不在本包重写一份。拖动与键盘调整最终都由调用方提交完整的 pending id 顺序。
 */
export function SessionQueuePanel({
  snapshot,
  canDeliver,
  pendingItemId = null,
  notice = null,
  onResume,
  onCancel,
  onEdit,
  onRequeue,
  onMove,
  onReorder,
  onDeliver,
  contentWidthClassName = DEFAULT_CONTENT_WIDTH_CLASS,
  rootClassName,
  onVisibleChange,
  mergesWithInputBelow: mergesWithInputBelowProp,
}: SessionQueuePanelProps): JSX.Element | null {
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState<{ id: string; version: number; text: string } | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ id: string; edge: "before" | "after" } | null>(null)
  // 拖动的来源用 ref 存一份：落点判定不能依赖「dragstart 的 setState 已经重渲染过」，
  // 同一个任务里连着发 dragstart/drop（真实浏览器里也够快）时 state 还是旧值。
  const draggingRef = useRef<string | null>(null)
  // 落点同理：松手时判定插到哪里，不能依赖 dragover 的 setState 已经重渲染过。
  const dropRef = useRef<{ id: string; edge: "before" | "after" } | null>(null)
  const requeuePending = useRef(false)
  const [requeueing, setRequeueing] = useState(false)

  const adjacency = useContext(QueuePanelAdjacencyContext)
  // 显式传的值优先，其次看 context，都没有时按"紧贴"处理（与改动前一致）。
  const mergesWithInputBelow = mergesWithInputBelowProp ?? adjacency ?? true
  const items = snapshot.items
  const visible = isQueuePanelVisible(snapshot, notice, Boolean(editing))
  // 回调走 ref：宿主若传内联箭头，每次渲染都是新引用，直接放进依赖数组会让
  // 这个 effect 每帧先跑清理（上报 false）再跑主体（上报 true）。宿主把状态
  // 存在 React state 里，逐帧 false→true 就是输入框上两角一闪一闪。
  // 上报本身只跟 visible 有关，回调取最新的即可。
  const onVisibleChangeRef = useRef(onVisibleChange)
  onVisibleChangeRef.current = onVisibleChange
  // 上报要在 early return 之前，否则"从显示变为不显示"这一步永远发不出去，
  // 宿主会一直以为面板还在占位。
  //
  // 用 layout 时机而不是 passive：本轮渲染里面板已经按新状态显示出（或收起）了，
  // 而宿主拿到的还是上一次的 `mergesWithPanelAbove`。被动 effect 在 paint 之后
  // 才跑，那次提交会先带着旧圆角画一帧，接缝处闪一下；layout 效果在同一提交、
  // paint 之前把新值同步给宿主，宿主紧接着重渲染，用户看不到中间态。
  useLayoutEffect(() => {
    onVisibleChangeRef.current?.(visible)
    return () => onVisibleChangeRef.current?.(false)
  }, [visible])
  // 空队列不占位；暂停态与冲突提示即使没有条目也要让用户看见。
  if (!visible) return null

  const pendingIds = items.filter(canEditQueuedMessage).map((item) => item.id)
  const collapsible = items.length > 3
  const visibleItems = collapsible && collapsed ? items.slice(0, 1) : items
  const pauseLabel = queuePauseReasonLabel(snapshot.pause_reason) ?? "已暂停"
  // 编辑器只在"这条还是当初那条"时保持打开。
  const activeEdit =
    editing &&
    (() => {
      const current = items.find((entry) => entry.id === editing.id)
      if (!current || current.status !== "pending" || current.version !== editing.version) {
        return null
      }
      return editing
    })()
  const detachedEdit = editing && !activeEdit ? editing : null

  const startEdit = (item: QueuedMessage) => {
    setEditing({ id: item.id, version: item.version, text: item.content })
  }

  const stopEdit = () => setEditing(null)

  const commitEdit = async (item: QueuedMessage) => {
    const content = editing?.text.trim() ?? ""
    if (!content) return
    const submitted = editing
    if (await onEdit(item, content)) {
      setEditing((current) => (current === submitted ? null : current))
    }
  }

  const handleDrop = (targetId: string, edge: "before" | "after") => {
    const sourceId = draggingRef.current
    draggingRef.current = null
    dropRef.current = null
    setDraggingId(null)
    setDropAt(null)
    if (!sourceId || sourceId === targetId) return
    const from = pendingIds.indexOf(sourceId)
    const to = pendingIds.indexOf(targetId)
    if (from < 0 || to < 0) return
    const next = [...pendingIds]
    next.splice(from, 1)
    // 落点在上半还是下半，决定插到这一条前面还是后面——跟那条深色分隔线说的是同一件事。
    const target = next.indexOf(targetId)
    next.splice(edge === "after" ? target + 1 : target, 0, sourceId)
    onReorder(next)
  }

  return (
    // 外层左右留白必须跟输入框一致：两边各自 mx-auto 居中，padding 不同的话
    // 即使 max-width 相同也会整体错开，看起来就是"没对齐"。
    // 用变量而不是写死 px：SDK 输入框用 --blade-chat-gutter（默认 1rem，
    // 容器查询下还会变），内置 Web 输入框外层是 px-5（20px）；调用方按
    // .blade-chat-queue 覆盖 --blade-chat-queue-gutter 即可对齐，两边共用
    // 同一套机制。
    <section part="queue" className={cn("blade-chat-queue shrink-0 pt-2", rootClassName)} aria-label="待执行消息">
      <div className={cn("mx-auto", contentWidthClassName)}>
        {/* 常驻的标题行去掉了：队列本身就是输入框后面那一层卡片，摆一行「待执行 · N
            拖动左侧手柄调整顺序」只是噪声。只有暂停与折叠这两件事需要落点时，才
            留一条极简的行。 */}
        {snapshot.paused || collapsible ? (
        <div className="flex items-center gap-2 px-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span className="font-medium">待执行 · {items.length}</span>
          {snapshot.paused && (
            <>
              <span className="inline-flex items-center gap-1 text-[hsl(var(--destructive))]">
                <PauseCircle size={12} />
                {pauseLabel}
              </span>
              <button
                type="button"
                onClick={onResume}
                className="h-6 rounded-md border border-[hsl(var(--border))] px-2 font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
              >
                继续执行
              </button>
            </>
          )}
          {collapsible && (
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              aria-expanded={!collapsed}
              className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              {collapsed ? "展开" : "折叠"}
              <ChevronDown size={12} className={cn(!collapsed && "rotate-180")} />
            </button>
          )}
        </div>
        ) : null}
        {notice && (
          <div className="blade-chat-queue-notice mt-2 flex items-start gap-1.5 text-xs text-[hsl(var(--destructive))]">
            <CircleAlert size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{notice}</span>
          </div>
        )}
        {detachedEdit && (
          <div className="mt-2 flex flex-col gap-2 text-xs">
            <span>原消息已变化，修改内容已保留</span>
            <textarea
              aria-label="保留的修改内容"
              value={detachedEdit.text}
              onChange={(event) => setEditing((current) => current ? { ...current, text: event.target.value } : current)}
              rows={2}
              className="w-full rounded border border-[hsl(var(--border))] bg-transparent p-2"
            />
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded border border-[hsl(var(--border))] px-2 py-1" disabled={requeueing} onClick={stopEdit}>放弃修改</button>
              {onRequeue && <button type="button" className="rounded bg-[hsl(var(--primary))] px-2 py-1 text-[hsl(var(--primary-foreground))] disabled:opacity-40" disabled={requeueing || !detachedEdit.text.trim()} onClick={async () => {
                if (requeuePending.current) return
                requeuePending.current = true
                setRequeueing(true)
                const submitted = editing
                try {
                  if (await onRequeue(detachedEdit.text.trim())) {
                    setEditing((current) => current === submitted ? null : current)
                  }
                } finally {
                  requeuePending.current = false
                  setRequeueing(false)
                }
              }}>作为新消息排队</button>}
            </div>
          </div>
        )}
        {/* 几条待执行消息在**同一个**框里，行间不加分隔线（只靠行距分开）；框比输入框
            窄一圈，整块露在输入框上方、不被输入框压住。上两角跟输入框的 22px 对齐；
            下两角只有在紧贴输入框时才切平（拼成一条完整轮廓），中间夹着别的内容时
            也圆起来。 */}
        <ul
          className={cn(
            QUEUE_INSET_CLASS,
            "flex max-h-56 flex-col overflow-y-auto rounded-t-[22px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-1.5 py-1.5",
            !mergesWithInputBelow && "rounded-b-[22px]",
          )}
        >
          {visibleItems.map((item) => {
            const position = items.indexOf(item) + 1
            const pending = canEditQueuedMessage(item)
            const busy = pendingItemId === item.id
            const isEditing = activeEdit?.id === item.id
            const pendingIndex = pendingIds.indexOf(item.id)
            // 「待执行」是默认态，每行都写一遍等于没写；只有推进中/异常才值得占位。
            const statusLabel = item.status === "pending" ? null : queuedMessageStatusLabel(item.status)
            const deliverable = canDeliver && canDeliverQueuedMessage(item)
            return (
              <li
                key={item.id}
                draggable={pending && !busy && !isEditing}
                onDragStart={(event) => {
                  draggingRef.current = item.id
                  setDraggingId(item.id)
                  // 拖影只取正文那一行：整行当拖影会把 hover 出来的操作按钮一起带走，
                  // 落到插入线旁边很难看。
                  const text = event.currentTarget.querySelector("[data-queue-text]")
                  if (text && event.dataTransfer) {
                    const rect = text.getBoundingClientRect()
                    event.dataTransfer.setDragImage(
                      text,
                      event.clientX - rect.left,
                      event.clientY - rect.top,
                    )
                  }
                }}
                onDragEnd={() => {
                  draggingRef.current = null
                  dropRef.current = null
                  setDraggingId(null)
                  setDropAt(null)
                }}
                onDragOver={(event) => {
                  if (!pending) return
                  event.preventDefault()
                  if (!draggingRef.current || draggingRef.current === item.id) return
                  // 落点在上半就插到这一条前面，下半就插到后面：深色分隔线画在同一边，
                  // 用户不用猜松手会发生什么。
                  const rect = event.currentTarget.getBoundingClientRect()
                  const edge = event.clientY > rect.top + rect.height / 2 ? "after" : "before"
                  dropRef.current = { id: item.id, edge }
                  setDropAt((current) =>
                    current?.id === item.id && current.edge === edge ? current : { id: item.id, edge },
                  )
                }}
                onDragLeave={() => {
                  if (dropRef.current?.id === item.id) dropRef.current = null
                  setDropAt((current) => (current?.id === item.id ? null : current))
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  const landed = dropRef.current
                  if (pending) handleDrop(item.id, landed?.id === item.id ? landed.edge : "before")
                }}
                className={cn(
                  "blade-chat-queue-item group relative flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px]",
                  pending && !isEditing && "cursor-grab active:cursor-grabbing",
                  busy && "opacity-60",
                  draggingId === item.id && "opacity-40",
                )}
              >
                {isEditing ? (
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <textarea
                      value={activeEdit?.text ?? ""}
                      onChange={(event) =>
                        setEditing((current) =>
                          current ? { ...current, text: event.target.value } : current,
                        )
                      }
                      rows={2}
                      aria-label={`编辑第 ${position} 条消息`}
                      className="w-full resize-none rounded-md border border-[hsl(var(--border))] bg-transparent px-2 py-1.5 text-sm leading-5 text-[hsl(var(--foreground))] outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={stopEdit}
                        className="h-7 rounded-md border border-[hsl(var(--border))] px-2 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => commitEdit(item)}
                        disabled={busy || !activeEdit?.text.trim()}
                        className="h-7 rounded-md bg-[hsl(var(--primary))] px-2 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-40"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* 落点：深色横线画在要被插入的那一侧，松手就插到这里。 */}
                    {dropAt?.id === item.id ? (
                      <span
                        aria-hidden="true"
                        // 跟左右分栏的把手用同一个颜色（app.css 的 .resize-line::after）：
                        // 默认是 foreground/55% 的软黑，容器可以覆盖 --resize-line-hover。
                        style={{ background: "var(--resize-line-hover, hsl(var(--foreground) / 0.55))" }}
                        className={cn(
                          "pointer-events-none absolute inset-x-1 h-[2px] rounded-full",
                          dropAt.edge === "before" ? "top-0" : "bottom-0",
                        )}
                      />
                    ) : null}
                    {/* 三条横向的拖动手柄：整行都能拖，它把「可拖动」这件事说出来；
                        键盘上 Alt+↑/↓ 也能调，去掉上下箭头按钮不等于键盘没法改顺序。 */}
                    <button
                      type="button"
                      disabled={!pending || busy}
                      aria-label={`调整第 ${position} 条的顺序（拖动，或按 Alt+上/下）`}
                      title="拖动调整顺序（Alt+上/下 也行）"
                      onKeyDown={(event) => {
                        if (!event.altKey) return
                        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
                        event.preventDefault()
                        // 到头了就不发请求：老的上/下箭头在这些位置是禁用的，键盘
                        // 路径保持同一个边界，别把「点了没用」换成「请求必然失败」。
                        const delta = event.key === "ArrowUp" ? -1 : 1
                        if (pendingIndex < 0) return
                        if (delta < 0 && pendingIndex === 0) return
                        if (delta > 0 && pendingIndex === pendingIds.length - 1) return
                        onMove(item, delta)
                      }}
                      className="-ml-0.5 flex h-5 w-4 shrink-0 cursor-grab items-center justify-center rounded text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] active:cursor-grabbing disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                    >
                      <Menu size={14} aria-hidden="true" />
                    </button>
                    <span
                      data-queue-text
                      className="min-w-0 flex-1 truncate pt-px text-[hsl(var(--foreground))]"
                    >
                      {item.content}
                    </span>
                    {item.error ? (
                      <span className="shrink-0 pt-1 text-[11px] text-[hsl(var(--destructive))]">{item.error}</span>
                    ) : busy ? (
                      <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <Loader2 size={11} className="animate-spin" />
                        处理中
                      </span>
                    ) : statusLabel ? (
                      <span className="shrink-0 pt-1 text-[11px] text-[hsl(var(--muted-foreground))]">{statusLabel}</span>
                    ) : null}
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover:opacity-100 group-has-[:focus-visible]:opacity-100">
                      <button
                        type="button"
                        aria-label={`立刻发送第 ${position} 条`}
                        title={deliverable ? "立刻发送" : "当前没有可接收补充的任务"}
                        disabled={busy || !deliverable}
                        onClick={() => onDeliver(item)}
                        className={LABEL_BUTTON}
                      >
                        <Send size={13} aria-hidden="true" />
                        立刻发送
                      </button>
                      <button
                        type="button"
                        aria-label={`编辑第 ${position} 条`}
                        title="编辑"
                        disabled={busy || !pending}
                        onClick={() => startEdit(item)}
                        className={ICON_BUTTON}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除第 ${position} 条`}
                        title="删除"
                        disabled={busy || !canCancelQueuedMessage(item)}
                        onClick={() => onCancel(item)}
                        className={ICON_BUTTON}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
