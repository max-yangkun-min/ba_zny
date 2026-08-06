import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import * as Tooltip from "@radix-ui/react-tooltip"
import { cn, copyToClipboard, sessionsApi, useSessionStore } from "@/agent"
import type { SessionInfo } from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { Check, Download, Link2, Loader2, Play, Settings } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { isGeneralChatSolutionId } from "./session-list-utils"
import { solutionRouteSegment } from "@/lib/solution-route"

type ReplaySpeed = 1 | 2 | 5
type PopoverSide = "top" | "right" | "bottom" | "left"

const SPEED_OPTIONS: Array<{ value: ReplaySpeed; label: string }> = [
  { value: 1, label: "1x" },
  { value: 2, label: "2x" },
  { value: 5, label: "5x" },
]

export function SessionSettingsMenu({
  session,
  side = "top",
}: { session: SessionInfo; side?: PopoverSide }) {
  const initialSpeed =
    session.replay_state?.status === "replay"
      ? ((session.replay_state.speed as ReplaySpeed | undefined) ?? 1)
      : 1
  const [open, setOpen] = useState(false)
  const [nameDraft, setNameDraft] = useState(session.intent || "")
  const [replaySpeed, setReplaySpeed] = useState<ReplaySpeed>(initialSpeed)
  const [isSavingName, setIsSavingName] = useState(false)
  const [isStartingReplay, setIsStartingReplay] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false)
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)

  useEffect(() => {
    setNameDraft(session.intent || "")
    setReplaySpeed(initialSpeed)
  }, [session.intent, initialSpeed])

  async function saveName() {
    const nextName = nameDraft.trim()
    if (isSavingName || nextName === (session.intent || "")) return
    setIsSavingName(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: nextName })
      patchSession(session.id, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    } finally {
      setIsSavingName(false)
    }
  }

  async function updateReplaySpeed(nextSpeed: ReplaySpeed) {
    setReplaySpeed(nextSpeed)
    if (session.replay_state?.status !== "replay") return
    const result = await sessionsApi.updateReplaySession(session.id, { speed: nextSpeed })
    patchSession(session.id, { replay_state: result.replay_state })
  }

  async function startReplaySession() {
    if (isStartingReplay) return
    setIsStartingReplay(true)
    try {
      const result = await sessionsApi.startReplaySession(session.id, replaySpeed)
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      window.location.href = `/chat/${result.session_id}`
    } catch (error) {
      // 后端会返回明确原因（如「不支持包含并行处理的会话作为回放范围」），
      // 必须弹给用户——否则按钮点下去毫无反馈，像是坏了。
      toast.error(error instanceof Error ? error.message : "开启回放会话失败")
    } finally {
      setIsStartingReplay(false)
    }
  }

  async function exportSession() {
    if (isExporting) return
    setIsExporting(true)
    try {
      await sessionsApi.exportSession(session.id)
    } catch (error) {
      toast.error(error instanceof Error ? `导出失败: ${error.message}` : "导出会话失败")
    } finally {
      setIsExporting(false)
    }
  }

  async function copyReplayLink() {
    const path = session.solution_id && !isGeneralChatSolutionId(session.solution_id)
      ? `/sol/${solutionRouteSegment(session.solution_id)}/sess/${session.id}/replay/new`
      : `/sess/${session.id}/replay/new`
    const url = new URL(path, window.location.origin)
    url.searchParams.set("speed", String(replaySpeed))
    const ok = await copyToClipboard(url.toString())
    if (!ok) return
    setLinkCopied(true)
    window.setTimeout(() => setLinkCopied(false), 2000)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          aria-haspopup="menu"
          aria-label="当前会话设置"
          title="当前会话设置"
        >
          <Settings size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={10}
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="z-50 w-72 max-w-[calc(100vw-24px)] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
      >
        <div className="space-y-2">
          <label
            htmlFor="current-session-name"
            className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]"
          >
            重命名对话
          </label>
          <div className="flex gap-2">
            <input
              id="current-session-name"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void saveName()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  setOpen(false)
                }
              }}
              className="min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs outline-none transition-colors focus:border-[hsl(var(--ring))]"
              placeholder="输入对话名称"
              disabled={isSavingName}
            />
            <button
              type="button"
              onClick={() => void saveName()}
              disabled={isSavingName || nameDraft.trim() === (session.intent || "")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              aria-label="保存名称"
            >
              {isSavingName ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Check size={14} />
              )}
            </button>
          </div>
        </div>

        <div className="mt-3 border-t border-[hsl(var(--border))] pt-3">
          <div className="mb-2 text-[10px] font-medium text-[hsl(var(--muted-foreground))]">
            回放速度
          </div>
          <div className="grid grid-cols-3 gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-0.5">
            {SPEED_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => void updateReplaySpeed(option.value)}
                className={cn(
                  "h-6 rounded text-[11px] font-medium transition-colors",
                  replaySpeed === option.value
                    ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-3 grid grid-cols-[1fr_auto_auto] gap-1.5">
          <button
            type="button"
            onClick={() => void startReplaySession()}
            disabled={isStartingReplay}
            className="flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-2.5 text-[11px] font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isStartingReplay ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Play size={14} />
            )}
            <span className="truncate">{isStartingReplay ? "创建中..." : "开启回放模式的新会话"}</span>
          </button>
          <button
            type="button"
            onClick={() => void exportSession()}
            disabled={isExporting}
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            导出会话
          </button>
          <Tooltip.Provider delayDuration={150}>
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  onClick={() => void copyReplayLink()}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  aria-label="复制回放模式链接"
                >
                  {linkCopied ? <Check size={14} /> : <Link2 size={14} />}
                </button>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  side="top"
                  className="z-[60] max-w-56 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1.5 text-[11px] leading-4 text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
                >
                  可以通过这个链接直接创建回放模式的对话。
                  <Tooltip.Arrow className="fill-[hsl(var(--popover))]" />
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          </Tooltip.Provider>
        </div>
      </PopoverContent>
    </Popover>
  )
}
