import {
  canCancelQueuedMessage,
  canDeliverQueuedMessage,
  canEditQueuedMessage,
  type QueuedMessage,
  queuePauseReasonLabel,
  queuedMessageStatusLabel,
  type SessionQueueSnapshot,
} from "@blade-hq/agent-client"
import {
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Loader2,
  PauseCircle,
  Pencil,
  Send,
  Trash2,
} from "lucide-react"
import { useRef, useState, type JSX } from "react"
import { cn } from "../lib/utils"

export interface SessionQueuePanelProps {
  snapshot: SessionQueueSnapshot
  /** 当前是否有可接收补充的运行任务（决定「立即补充」是否可用） */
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
}

const ACTION_BUTTON =
  "flex h-6 w-6 items-center justify-center rounded text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"

/**
 * 会话消息队列面板：输入框上方的「待执行 · N」区域。
 *
 * 纯展示组件，不持有会话状态；能否编辑/删除/补充全部用 agent-client 的判定函数，
 * 不在本包重写一份。上移/下移、拖动排序最终都由调用方提交完整的 pending id 顺序。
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
}: SessionQueuePanelProps): JSX.Element | null {
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState<{ id: string; version: number; text: string } | null>(
    null,
  )
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const requeuePending = useRef(false)
  const [requeueing, setRequeueing] = useState(false)

  const items = snapshot.items
  // 空队列不占位；暂停态与冲突提示即使没有条目也要让用户看见。
  if (items.length === 0 && !snapshot.paused && !notice && !editing) return null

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
      setEditing((current) => current === submitted ? null : current)
    }
  }

  const handleDrop = (targetId: string) => {
    const sourceId = draggingId
    setDraggingId(null)
    if (!sourceId || sourceId === targetId) return
    const from = pendingIds.indexOf(sourceId)
    const to = pendingIds.indexOf(targetId)
    if (from < 0 || to < 0) return
    const next = [...pendingIds]
    next.splice(from, 1)
    next.splice(to, 0, sourceId)
    onReorder(next)
  }

  return (
    <section
      className="blade-chat-queue shrink-0 border-t border-[hsl(var(--border))] px-4 pt-3"
      aria-label="待执行消息"
    >
      <div className="mx-auto max-w-[748px]">
        <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="font-medium text-[hsl(var(--foreground))]">待执行 · {items.length}</span>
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
        <ul className="mt-2 flex max-h-56 flex-col gap-1.5 overflow-y-auto">
          {visibleItems.map((item) => {
            const position = items.indexOf(item) + 1
            const pending = canEditQueuedMessage(item)
            const busy = pendingItemId === item.id
            const isEditing = activeEdit?.id === item.id
            const pendingIndex = pendingIds.indexOf(item.id)
            const statusLabel = queuedMessageStatusLabel(item.status)
            const deliverable = canDeliver && canDeliverQueuedMessage(item)
            return (
              <li
                key={item.id}
                draggable={pending && !busy}
                onDragStart={() => setDraggingId(item.id)}
                onDragEnd={() => setDraggingId(null)}
                onDragOver={(event) => {
                  if (pending) event.preventDefault()
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (pending) handleDrop(item.id)
                }}
                className={cn(
                  "blade-chat-queue-item flex items-start gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs",
                  busy && "opacity-60",
                  draggingId === item.id && "opacity-40",
                )}
              >
                <span className="mt-0.5 w-4 shrink-0 text-right tabular-nums text-[hsl(var(--muted-foreground))]">
                  {position}
                </span>
                <div className="min-w-0 flex-1">
                  {isEditing ? (
                    <div className="flex flex-col gap-1.5">
                      <textarea
                        value={activeEdit?.text ?? ""}
                        onChange={(event) =>
                          setEditing((current) =>
                            current ? { ...current, text: event.target.value } : current,
                          )
                        }
                        rows={2}
                        aria-label={`编辑第 ${position} 条消息`}
                        className="w-full resize-none rounded border border-[hsl(var(--border))] bg-transparent px-1.5 py-1 text-xs leading-5 text-[hsl(var(--foreground))] outline-none"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={stopEdit}
                          className="h-6 rounded-md border border-[hsl(var(--border))] px-2 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => commitEdit(item)}
                          disabled={busy || !activeEdit?.text.trim()}
                          className="h-6 rounded-md bg-[hsl(var(--primary))] px-2 font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="line-clamp-2 whitespace-pre-wrap break-words text-[hsl(var(--foreground))]">
                        {item.content}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
                        {statusLabel && <span>{statusLabel}</span>}
                        {busy && (
                          <span className="inline-flex items-center gap-1">
                            <Loader2 size={11} className="animate-spin" />
                            处理中
                          </span>
                        )}
                        {item.error && (
                          <span className="text-[hsl(var(--destructive))]">{item.error}</span>
                        )}
                      </div>
                    </>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`上移第 ${position} 条`}
                    title="上移"
                    disabled={busy || pendingIndex <= 0}
                    onClick={() => onMove(item, -1)}
                    className={ACTION_BUTTON}
                  >
                    <ChevronUp size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label={`下移第 ${position} 条`}
                    title="下移"
                    disabled={busy || pendingIndex < 0 || pendingIndex >= pendingIds.length - 1}
                    onClick={() => onMove(item, 1)}
                    className={ACTION_BUTTON}
                  >
                    <ChevronDown size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label={`编辑第 ${position} 条`}
                    title="编辑"
                    disabled={busy || !canEditQueuedMessage(item)}
                    onClick={() => startEdit(item)}
                    className={ACTION_BUTTON}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    aria-label={`删除第 ${position} 条`}
                    title="删除"
                    disabled={busy || !canCancelQueuedMessage(item)}
                    onClick={() => onCancel(item)}
                    className={ACTION_BUTTON}
                  >
                    <Trash2 size={12} />
                  </button>
                  <button
                    type="button"
                    aria-label={`立即补充第 ${position} 条`}
                    title={deliverable ? "立即补充" : "当前没有可接收补充的任务"}
                    disabled={busy || !deliverable}
                    onClick={() => onDeliver(item)}
                    className={ACTION_BUTTON}
                  >
                    <Send size={12} />
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
