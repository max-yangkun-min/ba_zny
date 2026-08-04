import { agentSocket, sessionsApi, useChatStore, useSessionStore } from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

type CheckpointTree = Awaited<ReturnType<typeof sessionsApi.getSessionCheckpoints>>
type CheckpointNode = CheckpointTree["nodes"][number]
type RewindMode = "both" | "conversation" | "code"

interface SkillRewindPickerProps {
  sessionId: string
  /** Composer rect from the double-Esc gesture; null centers the popover. */
  anchorRect: DOMRect | null
  onClose: () => void
}

const MODES: { mode: RewindMode; label: string; desc: string }[] = [
  { mode: "both", label: "恢复对话和文件", desc: "对话和技能文件都回到这条消息之前的样子（推荐）" },
  { mode: "conversation", label: "仅恢复对话", desc: "只把对话倒回这里，技能文件保持现在的样子" },
  { mode: "code", label: "仅恢复文件", desc: "只把技能文件还原到那时候，当前对话不变" },
]

function relativeTime(iso?: string): string {
  if (!iso) return ""
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return ""
  const min = Math.floor((Date.now() - t) / 60000)
  if (min < 1) return "刚刚"
  if (min < 60) return `${min} 分钟前`
  if (min < 60 * 24) return `${Math.floor(min / 60)} 小时前`
  const d = new Date(t)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
}

function previewText(node: CheckpointNode): string {
  const raw = (node.content_preview || node.content || "").replace(/\s+/g, " ").trim()
  return raw || "(空消息)"
}

// Full (un-collapsed) message text, restored into the composer after a rewind.
function previewSource(node: CheckpointNode): string {
  return node.content ?? node.content_preview ?? ""
}

export function SkillRewindPicker({ sessionId, anchorRect, onClose }: SkillRewindPickerProps) {
  const queryClient = useQueryClient()
  const setRewindDraft = useSessionStore((s) => s.setRewindDraft)
  const reloadSessionHistory = useSessionStore((s) => s.reloadSessionHistory)
  // Block restore while the agent is running — it edits skill_data/ live, so a
  // concurrent restore would race the agent's writes (mirrors SessionDetail).
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const containerRef = useRef<HTMLDivElement>(null)

  const [view, setView] = useState<"list" | "modes">("list")
  const [selected, setSelected] = useState<CheckpointNode | null>(null)
  const [highlight, setHighlight] = useState(0)
  const [busy, setBusy] = useState(false)

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["checkpoints", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSessionCheckpoints(sessionId, { signal }),
  })

  const nodes = useMemo(() => {
    const list = [...(data?.nodes ?? [])]
    list.sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""))
    return list
  }, [data])

  // Focus the popover on mount so arrow-key navigation works immediately.
  useEffect(() => {
    containerRef.current?.focus()
  }, [])

  const rowCount = view === "list" ? nodes.length : MODES.length
  const clampedHighlight = rowCount === 0 ? 0 : Math.min(highlight, rowCount - 1)

  async function applyRestore(node: CheckpointNode, mode: RewindMode) {
    if (busy || isStreaming) return
    setBusy(true)
    try {
      // linear=true: skill-editor rewinds drop everything after this point so
      // the timeline stays fork-free (no branch management).
      const result = await sessionsApi.checkoutSession(sessionId, node.id, "before", mode, true)
      if (mode !== "code") {
        // Put the rewound message back in the composer to re-send/edit.
        const draft = previewSource(node)
        setRewindDraft(sessionId, draft)
        reloadSessionHistory(sessionId)
        await queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
      }
      // Only refresh files when the backend actually restored them (a session
      // created before the feature was enabled has no snapshots → no-op).
      if (mode !== "conversation" && result.files_restored) {
        window.dispatchEvent(
          new CustomEvent("blade:workspace-files-changed", { detail: { sessionId } }),
        )
        await queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
      }
      // A rewind can finish after a delayed/missed chat:end left this tab's
      // streaming flag stale. Ask the server for the current run state instead
      // of blindly clearing it, so a real run started from another tab stays locked.
      await agentSocket?.refreshRunningState(sessionId).catch(() => undefined)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function openModes(node: CheckpointNode) {
    setSelected(node)
    setView("modes")
    setHighlight(0)
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault()
      if (view === "modes") {
        setView("list")
        setHighlight(0)
      } else {
        onClose()
      }
      return
    }
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setHighlight((h) => (rowCount === 0 ? 0 : (h + 1) % rowCount))
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setHighlight((h) => (rowCount === 0 ? 0 : (h - 1 + rowCount) % rowCount))
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      if (view === "list") {
        const node = nodes[clampedHighlight]
        if (node) openModes(node)
      } else if (selected) {
        void applyRestore(selected, MODES[clampedHighlight].mode)
      }
    }
  }

  const style: CSSProperties = anchorRect
    ? {
        position: "fixed",
        left: anchorRect.left,
        width: Math.max(anchorRect.width, 340),
        bottom: window.innerHeight - anchorRect.top + 8,
        zIndex: 50,
      }
    : {
        position: "fixed",
        left: "50%",
        bottom: "22%",
        transform: "translateX(-50%)",
        width: 380,
        zIndex: 50,
      }

  return createPortal(
    <>
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        className="fixed inset-0 z-40 cursor-default"
        onClick={onClose}
      />
      <div
        ref={containerRef}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={style}
        className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-2xl outline-none"
      >
        {view === "list" ? (
          <>
            <div className="border-b border-[hsl(var(--border))] px-4 py-2.5">
              <div className="text-sm font-medium text-[hsl(var(--foreground))]">回到之前的某一步</div>
              <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
                选一条你发过的消息，把进度倒回到那时候
              </div>
            </div>
            <div className="max-h-72 overflow-y-auto py-1">
              {isLoading && (
                <div className="px-4 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
                  正在读取历史…
                </div>
              )}
              {isError && (
                <div className="px-4 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
                  读取历史失败
                  <button
                    type="button"
                    className="ml-2 text-[hsl(var(--primary))] underline"
                    onClick={() => void refetch()}
                  >
                    重试
                  </button>
                </div>
              )}
              {!isLoading && !isError && nodes.length === 0 && (
                <div className="px-4 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
                  还没有可以回到的记录
                  <div className="mt-1 opacity-70">多和助手聊几句后，这里会出现可回退的节点</div>
                </div>
              )}
              {nodes.map((node, i) => (
                <button
                  type="button"
                  key={node.id}
                  onClick={() => openModes(node)}
                  onMouseEnter={() => setHighlight(i)}
                  className={`flex w-full items-start gap-2 px-4 py-2 text-left ${
                    i === clampedHighlight ? "bg-[hsl(var(--accent))]" : ""
                  }`}
                >
                  <span className="mt-0.5 shrink-0 text-[10px] tabular-nums text-[hsl(var(--muted-foreground))]">
                    {relativeTime(node.timestamp)}
                  </span>
                  <span className="line-clamp-2 text-xs text-[hsl(var(--foreground))]">
                    {previewText(node)}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="border-b border-[hsl(var(--border))] px-4 py-2.5">
              <div className="text-sm font-medium text-[hsl(var(--foreground))]">要怎么回到这一步？</div>
              {selected && (
                <div className="line-clamp-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                  {previewText(selected)}
                </div>
              )}
              {isStreaming && (
                <div className="mt-1 text-[11px] text-amber-500">助手运行中，结束后才能回退</div>
              )}
            </div>
            <div className="py-1">
              {MODES.map((m, i) => (
                <button
                  type="button"
                  key={m.mode}
                  disabled={busy || isStreaming}
                  onClick={() => selected && void applyRestore(selected, m.mode)}
                  onMouseEnter={() => setHighlight(i)}
                  className={`block w-full px-4 py-2 text-left ${
                    i === clampedHighlight ? "bg-[hsl(var(--accent))]" : ""
                  }`}
                >
                  <div className="text-xs font-medium text-[hsl(var(--foreground))]">{m.label}</div>
                  <div className="text-[11px] text-[hsl(var(--muted-foreground))]">{m.desc}</div>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="border-t border-[hsl(var(--border))] px-4 py-1.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          ↑↓ 选择 · Enter 确认 · Esc {view === "modes" ? "返回" : "取消"}
        </div>
      </div>
    </>,
    document.body,
  )
}
