import { useAgentAppearance } from "@/agent/api/public-config"
import { isReadOnlySession } from "@blade-hq/agent-client/internal"
import { getSessionTitleWithoutInternalId, withPersonalAgentIntentPrefix } from "../session/session-list-utils"
import {
  patchSessionCaches,
  sessionsApi,
  useAuthStore,
  useConnectionStore,
  useRuntimeFeaturesStore,
  useSessionDetail,
  useSessionMode,
  useSessionStore,
} from "@/agent"
import { getSceneSessionTitle, resolveAppScene } from "@/lib/app-scene"
import { Lightbulb, Pencil } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Link, useLocation } from "wouter"
import { getConnectionMeta } from "./connection-utils"
import { HeaderActions } from "./HeaderActions"
import { SceneBrand } from "./SceneBrand"
import { SessionActionDialogs } from "./SessionActionDialogs"
import { VersionBadge } from "./VersionBadge"
import { BrandLogos } from "./BrandLogos"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "../session/SessionTrajectorySwitcher"
import { SessionGroupBreadcrumb } from "./SessionGroupBreadcrumb"
import { AssistantHomeLink } from "./AssistantHomeLink"

export function GlobalHeader() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionDetail(activeSessionId)
  const mode = useSessionMode(activeSessionId)
  const queryClient = useQueryClient()
  const [location] = useLocation()
  const scene = resolveAppScene(location)
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const publicSharingEnabled = useRuntimeFeaturesStore(
    (state) => state.publicSharingEnabled,
  )
  const [handledReconnectAt, setHandledReconnectAt] = useState<number | null>(
    () => useConnectionStore.getState().lastConnectedAt,
  )
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const lastConnectedAt = useConnectionStore((state) => state.lastConnectedAt)
  const lastDisconnectedAt = useConnectionStore((state) => state.lastDisconnectedAt)

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const saveTitleGenRef = useRef(0)
  const titleSessionRef = useRef<string | null | undefined>(undefined)

  const { skillEditorTitle } = useAgentAppearance()
  const sessionIntent = session ? getSessionTitleWithoutInternalId(session, "") : ""
  const title = getSceneSessionTitle(session?.solution_id ?? session?.solution?.id, sessionIntent, skillEditorTitle) || "Blade"
  const isOwner = !isReadOnlySession(null, session)
  const bizRoleName = useMemo(() => {
    const bizRoleId = session?.biz_role_id?.trim()
    if (!bizRoleId) return null
    return (
      session?.solution?.roles?.find((role) => role.id === bizRoleId)?.name?.trim() ||
      bizRoleId
    )
  }, [session?.biz_role_id, session?.solution?.roles])
  const connectionMeta = getConnectionMeta(
    connectionStatus,
    reconnectAttempt,
    hasEverConnected,
  )

  useEffect(() => {
    if (
      connectionStatus !== "connected" ||
      lastConnectedAt == null ||
      lastDisconnectedAt == null ||
      lastConnectedAt <= lastDisconnectedAt ||
      lastConnectedAt === handledReconnectAt
    ) {
      return
    }

    toast.success("连接已恢复")
    setHandledReconnectAt(lastConnectedAt)
  }, [
    lastConnectedAt,
    lastDisconnectedAt,
    connectionStatus,
    handledReconnectAt,
  ])

  const beginEditTitle = useCallback(() => {
    if (!session || !isOwner) return
    setTitleDraft(getSessionTitleWithoutInternalId(session, ""))
    setEditingTitle(true)
  }, [isOwner, session])

  const cancelEditTitle = useCallback(() => {
    setEditingTitle(false)
    setTitleDraft("")
  }, [])

  const saveTitle = useCallback(async () => {
    if (!session || titleSaving) return
    const savedSessionId = session.id
    const gen = ++saveTitleGenRef.current
    const next = withPersonalAgentIntentPrefix(session, titleDraft)
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }

    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(savedSessionId, { intent: next })
      patchSessionCaches(savedSessionId, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      if (saveTitleGenRef.current === gen) {
        cancelEditTitle()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`标题保存失败：${message}`)
    } finally {
      if (saveTitleGenRef.current === gen) {
        setTitleSaving(false)
      }
    }
  }, [cancelEditTitle, queryClient, session, titleDraft, titleSaving])

  useEffect(() => {
    if (!editingTitle) return
    titleInputRef.current?.focus()
    titleInputRef.current?.select()
  }, [editingTitle])

  useEffect(() => {
    if (titleSessionRef.current === activeSessionId) return
    titleSessionRef.current = activeSessionId
    setEditingTitle(false)
    setTitleDraft("")
    setTitleSaving(false)
  }, [activeSessionId])

  return (
    <>
      <header className="relative flex h-14 items-center justify-between border-b border-[hsl(var(--border)/0.72)] bg-[hsl(var(--background)/0.84)] px-5 shadow-[0_1px_0_hsl(var(--background)/0.8),0_8px_24px_hsl(var(--background)/0.16)] backdrop-blur-xl before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-gradient-to-r before:from-transparent before:via-[hsl(var(--primary)/0.6)] before:to-transparent">
        <div className="flex items-center gap-2.5">
          {scene.id === "assistant" ? (
            <>
              <Link
                href="/chat"
                className="flex items-center gap-1.5 transition-opacity hover:opacity-80"
              >
                <BrandLogos />
              </Link>
              <VersionBadge />
            </>
          ) : (
            <SceneBrand scene={scene} />
          )}
        </div>

        <div className="flex min-w-0 items-center gap-2 px-4">
          <SessionGroupBreadcrumb />
          {activeSessionId && mode === "planning" && (
            <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-3 font-mono text-[11px] text-[hsl(var(--swf-warning))]">
              <Lightbulb size={12} />
              规划模式
            </span>
          )}
          {activeSessionId && session && !session.is_persistent ? (
            <span className="inline-flex h-8 shrink-0 items-center rounded-full border border-[hsl(var(--muted-foreground))/0.35] bg-[hsl(var(--muted-foreground))/0.12] px-3 font-mono text-[11px] text-muted-foreground">
              临时会话
            </span>
          ) : null}
          {editingTitle ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleDraft}
              disabled={titleSaving}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void saveTitle()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  cancelEditTitle()
                }
              }}
              className="h-8 min-w-0 max-w-[min(44vw,520px)] rounded-md border border-border bg-background px-2.5 font-mono text-[13px] text-foreground outline-none transition-colors focus:border-ring disabled:opacity-60"
              aria-label="编辑对话标题"
            />
          ) : (
            <div className="group/title flex min-w-0 items-center gap-1.5">
              <div className="truncate font-mono text-[13px] text-muted-foreground">
                {title}
              </div>
              {activeSessionId && isOwner ? (
                <button
                  type="button"
                  onClick={beginEditTitle}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-[opacity,background-color,color] hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring focus:outline-none group-hover/title:opacity-100"
                  aria-label="编辑对话标题"
                  title="编辑标题"
                >
                  <Pencil size={14} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          )}
          <SessionTrajectorySwitcher sessionId={activeSessionId} />
          {activeSessionId && session && isOwner ? (
            <SessionSettingsMenu session={session} side="bottom" />
          ) : null}
        </div>

        <div className="flex items-center gap-3 text-[13px] text-foreground">
          <div
            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] ${connectionMeta.pillClass}`}
            title={connectionMeta.label}
          >
            <span className={`inline-block h-2 w-2 rounded-full ${connectionMeta.dotClass}`} />
            <span className="hidden sm:inline">{connectionMeta.label}</span>
          </div>
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            bizRoleName={bizRoleName}
            onLogout={logout}
          />
          {scene.id === "skill-editor" && <AssistantHomeLink />}
        </div>
      </header>
      <SessionActionDialogs sessionId={activeSessionId} isOwner={isOwner} publicSharingEnabled={publicSharingEnabled} />
    </>
  )
}
