import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { SessionCompactionPreference } from "./SessionCompactionPreference"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  compactSession,
  patchSessionCaches,
  sessionsApi,
  useBladeClient,
  useUiStore,
} from "@/agent"
import type { SessionInfo } from "@/agent"
import { isSkillEditorSession } from "@/agent/components/session/session-utils"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { SessionMemoryToggle } from "@blade-hq/agent-react/internal"
import { useQueryClient } from "@tanstack/react-query"
import {
  Activity,
  AppWindow,
  Check,
  Download,
  History,
  ListTree,
  Loader2,
  Minimize2,
  MoreHorizontal,
  Play,
  Share2,
  Sparkles,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import {
  resolveSessionViewMode,
  useRenderModeStore,
} from "@/stores/render-mode-store"
import { useRegisterHeaderSessionMenu } from "./session-surface-registry"

type PopoverSide = "top" | "right" | "bottom" | "left"

export function SessionSettingsMenu({
  session,
  side = "top",
  variant = "header",
}: {
  session: SessionInfo
  side?: PopoverSide
  variant?: "header" | "inline"
}) {
  const [open, setOpen] = useState(false)
  const [nameDraft, setNameDraft] = useState(session.intent || "")
  const [isSavingName, setIsSavingName] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isCompacting, setIsCompacting] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const client = useBladeClient()
  const queryClient = useQueryClient()

  useRegisterHeaderSessionMenu(session.id, variant === "header")

  const activeView = useRenderModeStore((state) => resolveSessionViewMode(state, session.id))
  const openSessionTrajectory = useRenderModeStore((state) => state.openSessionTrajectory)
  const closeSessionTrajectory = useRenderModeStore((state) => state.closeSessionTrajectory)
  const publicSharingEnabled = useRuntimeFeaturesStore((state) => state.publicSharingEnabled)
  const groupsEnabled = useChatGroupsEnabled()
  const skillEditor = isSkillEditorSession(session)
  const canShare = publicSharingEnabled && session.viewer_role !== "viewer" && !session.is_persistent

  useEffect(() => {
    setNameDraft(session.intent || "")
  }, [session.intent])

  function dispatchSessionAction(commandId: string, extra?: Record<string, unknown>) {
    setOpen(false)
    if (commandId === "open_message_outline") {
      const ui = useUiStore?.getState?.()
      ui?.setRightPanelCollapsed(false)
      ui?.setActiveRightTab("outline", session.id)
    }
    window.dispatchEvent(
      new CustomEvent("blade:session-action", {
        detail: { commandId, sessionId: session.id, ...extra },
      }),
    )
  }

  async function saveName() {
    const nextName = nameDraft.trim()
    if (isSavingName || nextName === (session.intent || "")) return
    setIsSavingName(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: nextName })
      patchSessionCaches(session.id, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    } finally {
      setIsSavingName(false)
    }
  }

  async function exportSession() {
    if (isExporting) return
    setIsExporting(true)
    try {
      await sessionsApi.exportSession(session.id)
      setOpen(false)
    } catch (error) {
      toast.error(error instanceof Error ? `导出失败: ${error.message}` : "导出会话失败")
    } finally {
      setIsExporting(false)
    }
  }

  async function handleCompact() {
    if (isCompacting) return
    setIsCompacting(true)
    setOpen(false)
    try {
      const result = await compactSession(session.id)
      if (result.status === "disabled") {
        toast.error("整理功能已关闭")
        return
      }
      if (result.status === "skipped") {
        toast.info(String(result.message || "对话还比较短，无需整理"))
        return
      }
      if (result.status === "error" && result.code === 409) {
        toast.info("当前正在回复或整理中，请稍后再试")
        return
      }
      if (result.status === "error") {
        toast.error(String(result.message || "整理失败"))
      }
    } catch (error) {
      toast.error((error as Error).message || "整理失败")
    } finally {
      setIsCompacting(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-haspopup="menu"
          aria-label="当前会话设置"
          title="会话操作与设置"
        >
          <MoreHorizontal size={16} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={8}
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="z-50 w-72 max-w-[calc(100vw-24px)] rounded-2xl border border-border bg-popover p-2 text-popover-foreground shadow-[var(--swf-shadow-overlay)]"
      >
        <div className="space-y-1">
          <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
            视图与回溯
          </div>
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              if (activeView === "trajectory") {
                closeSessionTrajectory(session.id)
              } else {
                openSessionTrajectory(session.id)
              }
            }}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
          >
            <span className="inline-flex items-center gap-2">
              <Activity size={14} className="shrink-0 text-muted-foreground" />
              {activeView === "trajectory" ? "关闭轨迹并回到对话" : "查看执行轨迹"}
            </span>
            {activeView === "trajectory" ? (
              <span className="rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                开启中
              </span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => dispatchSessionAction("open_message_outline")}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
          >
            <ListTree size={14} className="shrink-0 text-muted-foreground" />
            消息脉络
          </button>
          {groupsEnabled && !skillEditor ? (
            <button
              type="button"
              onClick={() => {
                const anchorRect = triggerRef.current?.getBoundingClientRect() ?? null
                dispatchSessionAction("rewind_session", { anchorRect })
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
            >
              <History size={14} className="shrink-0 text-muted-foreground" />
              回到之前的某一步
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => dispatchSessionAction("replay_session")}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
          >
            <Play size={14} className="shrink-0 text-muted-foreground" />
            回放这个对话
          </button>
        </div>

        <div className="my-1.5 border-t border-border/70" />

        <div className="space-y-1">
          <div className="px-2.5 pt-0.5 pb-0.5 text-[11px] font-medium text-muted-foreground">
            沉淀与分享
          </div>
          {!skillEditor ? (
            <>
              <button
                type="button"
                onClick={() => dispatchSessionAction("extract_skill")}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
              >
                <Sparkles size={14} className="shrink-0 text-muted-foreground" />
                提取技能
              </button>
              <button
                type="button"
                onClick={() => dispatchSessionAction("generate_app")}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
              >
                <AppWindow size={14} className="shrink-0 text-muted-foreground" />
                生成应用
              </button>
            </>
          ) : null}
          {canShare ? (
            <button
              type="button"
              onClick={() => dispatchSessionAction("share_session")}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
            >
              <Share2 size={14} className="shrink-0 text-muted-foreground" />
              分享会话
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void exportSession()}
            disabled={isExporting}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isExporting ? (
              <Loader2 size={14} className="shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Download size={14} className="shrink-0 text-muted-foreground" />
            )}
            导出会话记录
          </button>
        </div>

        <div className="my-1.5 border-t border-border/70" />

        <div className="space-y-2 px-1.5 pb-1">
          <button
            type="button"
            onClick={() => void handleCompact()}
            disabled={isCompacting}
            className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Minimize2 size={14} className="shrink-0 text-muted-foreground" />
            整理对话上下文
          </button>

          {session.viewer_role !== "viewer" && !session.replay_state ? <SessionCompactionPreference sessionId={session.id} active={open} /> : null}

          <div className="px-1">
            <SessionMemoryToggle
              client={client}
              sessionId={session.id}
              enabled={session.memory_enabled !== false}
              onSaved={(_savedSessionId, enabled) =>
                patchSessionCaches(session.id, { memory_enabled: enabled })
              }
              onError={(error) =>
                toast.error(error instanceof Error ? `保存失败: ${error.message}` : "保存会话记忆设置失败")
              }
            />
          </div>

          <div className="space-y-1 px-1 pt-0.5">
            <label htmlFor={`session-name-${session.id}`} className="block text-[11px] text-muted-foreground">
              对话名称
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id={`session-name-${session.id}`}
                type="text"
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault()
                    void saveName()
                  }
                }}
                placeholder="输入对话名称"
                className="min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground outline-none transition-colors focus:border-ring"
              />
              <button
                type="button"
                onClick={() => void saveName()}
                disabled={isSavingName || nameDraft.trim() === (session.intent || "")}
                aria-label="保存对话名称"
                title="保存对话名称"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isSavingName ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              </button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
