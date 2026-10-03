import {
  Command,
  CommandItem,
  CommandList,
} from "@blade-hq/ui/components/command"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { reloadSessionHistory, sessionsApi, useSessionState, useSessionStore } from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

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
  // Block restore while the agent is running — it edits skill_data/ live, so a
  // concurrent restore would race the agent's writes (mirrors SessionDetail).
  const isStreaming = useSessionState(sessionId, (s) => s.isStreaming)
  const commandRef = useRef<HTMLDivElement>(null)

  const [view, setView] = useState<"list" | "modes">("list")
  const [selected, setSelected] = useState<CheckpointNode | null>(null)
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

  // 列表与模式两屏各是一个 Command（按 view 重新挂载，高亮回到第一项）；挂载后把焦点交给它，
  // 方向键与回车立刻可用。
  // biome-ignore lint/correctness/useExhaustiveDependencies: view 是有意的触发依赖——换屏后重新聚焦新挂载的 Command
  useEffect(() => {
    commandRef.current?.focus()
  }, [view])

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
        await reloadSessionHistory(sessionId)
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
      // 整窗重载会一并对齐运行状态；恢复了对话的分支上面已经重载过，不再重复。
      if (mode === "code") await reloadSessionHistory(sessionId).catch(() => false)
      if (result.warning) toast.warning(result.warning)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function openModes(node: CheckpointNode) {
    setSelected(node)
    setView("modes")
  }

  // 锚点：连按两次 Esc 时输入框的位置，弹层贴着它的上沿展开；没有位置时居中偏下。
  const anchorStyle: CSSProperties = anchorRect
    ? {
        position: "fixed",
        left: anchorRect.left,
        top: anchorRect.top,
        width: Math.max(anchorRect.width, 340),
        height: 0,
      }
    : { position: "fixed", left: "50%", bottom: "22%", width: 0, height: 0 }
  const contentWidth = anchorRect ? Math.max(anchorRect.width, 340) : 380

  const itemClassName =
    "rounded-none px-4 py-2 text-left data-selected:bg-accent [&>svg:last-child]:hidden"

  return (
    <Popover
      open
      modal
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <PopoverAnchor asChild>
        <div aria-hidden="true" style={anchorStyle} className="pointer-events-none" />
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align={anchorRect ? "start" : "center"}
        sideOffset={anchorRect ? 8 : 0}
        style={{ width: contentWidth }}
        className="gap-0 overflow-hidden rounded-xl border border-border bg-popover p-0 shadow-2xl ring-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          commandRef.current?.focus()
        }}
        onEscapeKeyDown={(event) => {
          // 模式屏里 Esc 先退回列表，列表屏里才关闭。
          if (view === "modes") {
            event.preventDefault()
            setView("list")
          }
        }}
      >
        {view === "list" ? (
          <>
            <div className="border-b border-border px-4 py-2.5">
              <div className="text-sm font-medium text-foreground">回到之前的某一步</div>
              <div className="text-[11px] text-muted-foreground">
                选一条你发过的消息，把进度倒回到那时候
              </div>
            </div>
            <Command
              key="list"
              ref={commandRef}
              // cmdk 的方向键 / 回车挂在根上：根要能接住焦点（不进 Tab 序列）。
              tabIndex={-1}
              loop
              shouldFilter={false}
              label="回到之前的某一步"
              className="rounded-none! bg-transparent p-0 outline-none"
            >
              <CommandList className="max-h-72 py-1">
                {isLoading && (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    正在读取历史…
                  </div>
                )}
                {isError && (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    读取历史失败
                    <button
                      type="button"
                      className="ml-2 text-primary underline"
                      onClick={() => void refetch()}
                    >
                      重试
                    </button>
                  </div>
                )}
                {!isLoading && !isError && nodes.length === 0 && (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    还没有可以回到的记录
                    <div className="mt-1 opacity-70">多和助手聊几句后，这里会出现可回退的节点</div>
                  </div>
                )}
                {nodes.map((node) => (
                  <CommandItem
                    key={node.id}
                    value={node.id}
                    onSelect={() => openModes(node)}
                    className={`items-start gap-2 ${itemClassName}`}
                  >
                    <span className="mt-0.5 shrink-0 text-[10px] tabular-nums text-muted-foreground">
                      {relativeTime(node.timestamp)}
                    </span>
                    <span className="line-clamp-2 text-xs text-foreground">
                      {previewText(node)}
                    </span>
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
          </>
        ) : (
          <>
            <div className="border-b border-border px-4 py-2.5">
              <div className="text-sm font-medium text-foreground">要怎么回到这一步？</div>
              {selected && (
                <div className="line-clamp-1 text-[11px] text-muted-foreground">
                  {previewText(selected)}
                </div>
              )}
              {isStreaming && (
                <div className="mt-1 text-[11px] text-amber-500">助手运行中，结束后才能回退</div>
              )}
            </div>
            <Command
              key="modes"
              ref={commandRef}
              // cmdk 的方向键 / 回车挂在根上：根要能接住焦点（不进 Tab 序列）。
              tabIndex={-1}
              loop
              shouldFilter={false}
              label="要怎么回到这一步"
              className="rounded-none! bg-transparent p-0 outline-none"
            >
              <CommandList className="max-h-none py-1">
                {MODES.map((m) => (
                  <CommandItem
                    key={m.mode}
                    value={m.mode}
                    disabled={busy || isStreaming}
                    onSelect={() => selected && void applyRestore(selected, m.mode)}
                    className={`block ${itemClassName}`}
                  >
                    <div className="text-xs font-medium text-foreground">{m.label}</div>
                    <div className="text-[11px] text-muted-foreground">{m.desc}</div>
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
          </>
        )}
        <div className="border-t border-border px-4 py-1.5 text-[10px] text-muted-foreground">
          ↑↓ 选择 · Enter 确认 · Esc {view === "modes" ? "返回" : "取消"}
        </div>
      </PopoverContent>
    </Popover>
  )
}
