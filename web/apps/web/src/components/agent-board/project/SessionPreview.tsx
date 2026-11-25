import { useAgentAppearance } from "@/agent/api/public-config"
import {
  type MessageContent,
  patchSessionCaches,
  sessionsApi,
  useAuthStore,
  useRuntimeFeaturesStore,
  useSessionDetail,
  useSessionState,
  useSessionStore,
} from "@/agent"
import type { ChatViewClassNames } from "@blade-hq/agent-react/internal"
import type { AgentBoardProject, AgentBoardSession, BoardTask } from "@/components/agent-board/api/types"
import { CenterPanel } from "@/components/layout/CenterPanel"
import { SessionActionDialogs } from "@/components/layout/SessionActionDialogs"
import { SessionSettingsMenu } from "@/components/session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "@/components/session/SessionTrajectorySwitcher"
import { prependProjectContextToMessage } from "@/lib/project-message-context"
import { Check, LayoutGrid, Pencil, X } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { ProjectSessionEmptyState } from "./ProjectSessionEmptyState"
import {
  getMessageContentText,
  getProjectDisplayName,
  isWorkerTaskSession,
  normalizeText,
} from "./project-model"

export function SessionPreview({
  session,
  title,
  project,
  task,
  onOpenTask,
  onProjectNameChange,
  taskProgressBanner,
  onTaskTitleChange,
  onTaskDescriptionChange,
  surface = "card",
  leadingControls,
  layoutControls,
  chatClassNames,
  scrollToStartKey,
  scrollToEntryKey,
  initialDraft,
  initialDraftKey,
}: {
  session: AgentBoardSession
  title: string
  project: AgentBoardProject | null
  task: BoardTask | null
  onOpenTask?: (taskId: number) => void
  onProjectNameChange?: (name: string) => Promise<void>
  taskProgressBanner?: ReactNode
  onTaskTitleChange: (taskId: number, nextTitle: string) => Promise<void>
  onTaskDescriptionChange: (taskId: number, nextDescription: string) => Promise<void>
  surface?: "card" | "embedded"
  leadingControls?: ReactNode
  layoutControls?: ReactNode
  chatClassNames?: ChatViewClassNames
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  initialDraft?: string
  initialDraftKey?: string
}) {
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessionInfo = useSessionDetail(session.session_id)
  const currentUserId = useAuthStore((s) => s.user?.id)
  const publicSharingEnabled = useRuntimeFeaturesStore((s) => s.publicSharingEnabled)
  const sessionId = session.session_id
  const isOwnedByMe = !session.owner_user_id || session.owner_user_id === currentUserId

  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")
  const [editingProjectName, setEditingProjectName] = useState(false)
  const [projectNameValue, setProjectNameValue] = useState("")
  const existingMessages = useSessionState(sessionId, (state) => state.messages)
  const { softwareFactoryTitle } = useAgentAppearance()
  const isFirstSend = (existingMessages?.length ?? 0) === 0
  const syncedDescriptionRef = useRef<string | null>(null)

  const isWorkerSession = isWorkerTaskSession(session)

  useEffect(() => {
    if ((existingMessages?.length ?? 0) > 0) {
      localStorage.removeItem(`factory-session-initializing:${sessionId}`)
    }
  }, [existingMessages?.length, sessionId])

  useEffect(() => {
    setActiveSession(sessionId)
    patchSessionCaches(sessionId, { viewer_role: isOwnedByMe ? "owner" : "viewer" })
  }, [isOwnedByMe, sessionId, setActiveSession])

  const ready = activeSessionId === sessionId

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.code !== "KeyD") {
        return
      }
      e.preventDefault()
      if (!e.repeat) {
        window.open(`/debug/${sessionId}`, "_blank", "noopener,noreferrer")
      }
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [sessionId])

  const startEdit = useCallback(() => {
    setEditValue(title)
    setEditing(true)
  }, [title])

  const saveEdit = useCallback(async () => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== title) {
      await sessionsApi.updateSession(sessionId, { intent: trimmed })
      patchSessionCaches(sessionId, { intent: trimmed })
      if (task) {
        await onTaskTitleChange(task.id, trimmed)
      }
    }
    setEditing(false)
  }, [editValue, title, sessionId, task, onTaskTitleChange])

  const startProjectNameEdit = useCallback(() => {
    setProjectNameValue(project?.name ?? "")
    setEditingProjectName(true)
  }, [project?.name])

  const saveProjectName = useCallback(async () => {
    const trimmed = projectNameValue.trim()
    if (trimmed && onProjectNameChange) await onProjectNameChange(trimmed)
    setEditingProjectName(false)
  }, [onProjectNameChange, projectNameValue])

  const onBeforeSend = useCallback(
    (content: MessageContent) => {
      if (!isFirstSend) {
        return content
      }

      return prependProjectContextToMessage(content, project, project?.id?.toString())
    },
    [isFirstSend, project],
  )

  useEffect(() => {
    if (!task || normalizeText(task.description) || !existingMessages?.length) return
    const firstUserMessage = existingMessages.find((message) => message.role === "user")
    if (!firstUserMessage) return
    const description = getMessageContentText(firstUserMessage.content)
    if (!description || syncedDescriptionRef.current === description) return
    syncedDescriptionRef.current = description
    void onTaskDescriptionChange(task.id, description)
  }, [existingMessages, onTaskDescriptionChange, task])

  return (
    <div
      className={
        surface === "embedded"
          ? "flex h-full min-w-0 flex-col overflow-hidden border-r border-border bg-card"
          : "flex h-full min-w-0 flex-col overflow-hidden rounded-[8px] border border-border bg-card"
      }
    >
      <div className="flex h-14 items-center justify-between gap-2 border-b border-border bg-card px-4">
        {leadingControls}
        <div className="min-w-0 flex-1">
          {editingProjectName ? (
            <div className="flex items-center gap-1">
              <input
                className="min-w-0 flex-1 rounded-[8px] border border-border bg-background px-2 py-1 text-sm font-semibold outline-none"
                value={projectNameValue}
                onChange={(event) => setProjectNameValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveProjectName()
                  if (event.key === "Escape") setEditingProjectName(false)
                }}
                // biome-ignore lint/a11y/noAutofocus: inline project rename needs focus
                autoFocus
              />
              <button type="button" className="grid h-7 w-7 place-items-center rounded text-[hsl(var(--swf-success))] hover:bg-muted" onClick={() => void saveProjectName()}>
                <Check size={14} />
              </button>
              <button type="button" className="grid h-7 w-7 place-items-center rounded text-muted-foreground hover:bg-muted" onClick={() => setEditingProjectName(false)}>
                <X size={14} />
              </button>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[15px] font-semibold">{project ? getProjectDisplayName(project) : softwareFactoryTitle}</span>
              {onProjectNameChange ? (
                <button type="button" className="grid h-6 w-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted" onClick={startProjectNameEdit} title="修改项目名称">
                  <Pencil size={12} />
                </button>
              ) : null}
            </div>
          )}

          {!editingProjectName ? editing ? (
            <div className="mt-0.5 flex items-center gap-1">
              <input
                className="min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-[11px] outline-none"
                value={editValue}
                onChange={(event) => setEditValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveEdit()
                  if (event.key === "Escape") setEditing(false)
                }}
                // biome-ignore lint/a11y/noAutofocus: inline conversation rename needs focus
                autoFocus
              />
              <button type="button" className="text-[hsl(var(--swf-success))]" onClick={() => void saveEdit()}><Check size={12} /></button>
              <button type="button" className="text-muted-foreground" onClick={() => setEditing(false)}><X size={12} /></button>
            </div>
          ) : (
            <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              <span className="truncate">{title}</span>
              <button type="button" className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-muted" onClick={startEdit} title="修改对话名称"><Pencil size={10} /></button>
              {task && onOpenTask ? (
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  title={`关联看板任务 #${task.id}，点击查看任务详情`}
                  className="ml-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-[10.5px] font-semibold text-foreground transition-colors hover:bg-muted"
                >
                  <LayoutGrid size={10} />#{task.id}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <SessionTrajectorySwitcher sessionId={sessionId} />
          {isOwnedByMe && sessionInfo ? (
            <SessionSettingsMenu session={sessionInfo} side="bottom" />
          ) : null}
          {layoutControls}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {!ready ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            加载中...
          </div>
        ) : (
          <CenterPanel
            sessionId={sessionId}
            onBeforeSend={isWorkerSession ? undefined : onBeforeSend}
            scrollToStartKey={scrollToStartKey}
            scrollToEntryKey={scrollToEntryKey}
            initialDraft={initialDraft}
            initialDraftKey={initialDraftKey}
            emptyState={<ProjectSessionEmptyState sessionId={sessionId} />}
            composerBanner={taskProgressBanner}
            chatClassNames={chatClassNames}
          />
        )}
      </div>
      <SessionActionDialogs
        sessionId={sessionId}
        isOwner={isOwnedByMe}
        publicSharingEnabled={publicSharingEnabled}
      />
    </div>
  )
}
