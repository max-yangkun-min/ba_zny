import { canRevealRightTab } from "../lib/right-tab-registry"
import type { AgentSession, AgentSessionEvents, TurnProjection } from "@blade-hq/agent-client/internal"
import { isPlanUpdateTool, parsePlanUpdate } from "@blade-hq/agent-react/internal"
import { isAgentBrowserShutdownToolCall, isAgentBrowserToolCall } from "../lib/agent-browser-command"
import { revealWorkspaceArtifact } from "../lib/artifact-reveal"
import { dispatchBladeBridge, postToParent } from "../lib/parent-bridge"
import { resolveTextPreviewType, toSessionRelativeFilePath } from "../lib/session-file-preview"
import { buildToolUiPreviewTarget, isAppDevApplicationPreview, isUiMeta } from "../lib/ui-meta"
import { useGisStore } from "../stores/gis-store"
import { useSessionStore } from "../stores/session-store"
import { type PreviewTarget, useUiStore } from "../stores/ui-store"
import { getCachedSessionDetail, getSessionQueryClient, patchSessionCaches } from "./session-cache"
import { sessionRegistry } from "./session-registry"

type WorkspaceFilesChangedEvent = {
  sessionId: string
  filePath?: string
  workspacePath?: string
}

let onWorkspaceFilesChanged: ((event: WorkspaceFilesChangedEvent) => void) | null = null

export function setOnWorkspaceFilesChanged(fn: ((event: WorkspaceFilesChangedEvent) => void) | null) {
  onWorkspaceFilesChanged = fn
}

function invalidate(queryKey: readonly unknown[]) {
  void getSessionQueryClient()?.invalidateQueries({ queryKey })
}

function invalidateSessionFiles(sessionId: string, filePaths: readonly string[] | undefined) {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  if (filePaths?.length) {
    for (const filePath of filePaths) {
      void queryClient.invalidateQueries({ queryKey: ["session-file", sessionId, filePath] })
      void queryClient.invalidateQueries({ queryKey: ["session-image", sessionId, filePath] })
    }
    return
  }
  void queryClient.invalidateQueries({
    predicate: (query) => {
      const [root, sid] = query.queryKey as unknown[]
      return (root === "session-file" || root === "session-image") && sid === sessionId
    },
  })
}

const WORKSPACE_CHANGE_DEBOUNCE_MS = 150

type PendingWorkspaceChange = {
  paths: Set<string> | null
  workspacePath?: string
  timer: ReturnType<typeof setTimeout>
}

const pendingWorkspaceChanges = new Map<string, PendingWorkspaceChange>()

function normalizeWorkspaceDir(path: string): string {
  const trimmed = path.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
  return trimmed === "" ? "." : trimmed
}

function parentWorkspaceDir(path: string): string {
  const normalized = normalizeWorkspaceDir(path)
  const slash = normalized.lastIndexOf("/")
  return slash < 0 ? "." : normalized.slice(0, slash)
}

function invalidateFileTree(sessionId: string, paths: ReadonlySet<string> | null) {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  if (!paths || paths.size === 0) {
    void queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
    return
  }
  const dirs = new Set<string>()
  for (const path of paths) {
    dirs.add(parentWorkspaceDir(path))
    if (path.endsWith("/")) dirs.add(normalizeWorkspaceDir(path))
  }
  void queryClient.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey as unknown[]
      if (key[0] !== "file-tree" || key[1] !== sessionId) return false
      const dir = key[key.length - 1]
      return typeof dir === "string" && dirs.has(normalizeWorkspaceDir(dir))
    },
  })
}

function flushWorkspaceChange(sessionId: string) {
  const pending = pendingWorkspaceChanges.get(sessionId)
  if (!pending) return
  pendingWorkspaceChanges.delete(sessionId)
  invalidateFileTree(sessionId, pending.paths)
  const filePath = pending.paths?.size === 1 ? [...pending.paths][0] : undefined
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<WorkspaceFilesChangedEvent>("blade:workspace-files-changed", {
        detail: { sessionId, filePath, workspacePath: pending.workspacePath },
      }),
    )
  }
  onWorkspaceFilesChanged?.({ sessionId, filePath })
}

export function notifyWorkspaceFilesChanged(
  sessionId: string,
  change: { filePath?: string; paths?: readonly string[]; workspacePath?: string } = {},
) {
  const filePaths = change.filePath ? [change.filePath] : change.paths
  invalidateSessionFiles(sessionId, filePaths)
  const pending = pendingWorkspaceChanges.get(sessionId)
  const paths: Set<string> | null = filePaths?.length
    ? new Set([...(pending?.paths ?? []), ...filePaths])
    : null
  if (pending) clearTimeout(pending.timer)
  pendingWorkspaceChanges.set(sessionId, {
    paths: pending && pending.paths === null ? null : paths,
    workspacePath: change.workspacePath ?? pending?.workspacePath,
    timer: setTimeout(() => flushWorkspaceChange(sessionId), WORKSPACE_CHANGE_DEBOUNCE_MS),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveArtifactType(contentType: string): PreviewTarget["type"] {
  const normalized = contentType.trim().toLowerCase()
  if (["markdown", "md", "text/markdown", "text/x-markdown"].includes(normalized)) return "markdown"
  if (normalized === "html" || normalized === "text/html") return "html"
  if (normalized === "url" || normalized === "text/uri-list") return "url"
  if (normalized === "pdf" || normalized === "application/pdf") return "pdf"
  if (
    normalized === "docx" ||
    normalized === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx"
  }
  if (
    [
      "excel",
      "xlsx",
      "xls",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-excel",
    ].includes(normalized)
  ) {
    return "excel"
  }
  if (
    [
      "pptx",
      "ppt",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.ms-powerpoint",
      "application/vnd.ms-powerpoint.presentation.macroenabled.12",
    ].includes(normalized)
  ) {
    return "ppt"
  }
  if (normalized === "csv" || normalized === "text/csv") return "csv"
  if (normalized === "image" || normalized.startsWith("image/")) return "image"
  return "file"
}

function isHiddenPath(filePath: string): boolean {
  return filePath.split("/").some((segment) => segment.startsWith("."))
}

function isActiveSession(sessionId: string): boolean {
  return useSessionStore.getState().activeSessionId === sessionId
}

function buildAuthedUrl(path: string): string {
  return sessionAuthedUrlBuilder ? sessionAuthedUrlBuilder(path) : path
}

let sessionAuthedUrlBuilder: ((path: string) => string) | null = null

export function setSessionAuthedUrlBuilder(builder: ((path: string) => string) | null) {
  sessionAuthedUrlBuilder = builder
}

function revealArtifact(sessionId: string, event: AgentSessionEvents["artifact"]) {
  if (isHiddenPath(event.filePath) || !isActiveSession(sessionId)) return
  const relPath = toSessionRelativeFilePath(sessionId, event.filePath)
  if (event.kind === "updated" && event.oldString != null && event.newString != null) {
    if (resolveTextPreviewType(relPath) === "html") {
      const target = buildToolUiPreviewTarget(
        { target: "preview", height: 240, sourcePath: relPath, title: event.title },
        "",
        sessionId,
      )
      if (target) revealWorkspaceArtifact(target, relPath)
      return
    }
    revealWorkspaceArtifact(
      { type: "diff", content: event.newString, oldContent: event.oldString, title: event.title, key: relPath },
      relPath,
    )
    return
  }
  const type = resolveArtifactType(event.contentType)
  const filePath = `/api/sessions/${sessionId}/files/${encodeURIComponent(relPath)}`
  const fileUrl = buildAuthedUrl(filePath)
  const content =
    type === "ppt"
      ? filePath
      : type === "image" || type === "pdf" || type === "docx" || type === "excel"
        ? fileUrl
        : event.content
  revealWorkspaceArtifact(
    {
      type,
      content,
      sourceUrl: type === "ppt" ? fileUrl : undefined,
      title: event.title,
      key: relPath,
      servePath: type === "html" ? relPath : undefined,
      revision: Date.now(),
    },
    relPath,
  )
}

function parseCaptureResult(result: unknown): { stream_id: string; title?: string } | null {
  let value = result
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== "object") return null
  const output = (value as { output?: unknown }).output
  if (typeof output === "string") {
    try {
      value = JSON.parse(output)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== "object") return null
  const streamId = (value as { stream_id?: unknown }).stream_id
  if (typeof streamId !== "string" || !streamId.trim()) return null
  const windowInfo = (value as { window?: unknown }).window
  let title: string | undefined
  if (windowInfo && typeof windowInfo === "object") {
    const label = [(windowInfo as { app?: unknown }).app, (windowInfo as { title?: unknown }).title]
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .join(" · ")
    if (label) title = `电脑窗口：${label}`
  }
  return { stream_id: streamId, title }
}

function isGisList(value: unknown, key: "goals" | "resources" | "targets"): value is Record<string, unknown[]> {
  return isRecord(value) && Array.isArray(value[key])
}

function deliverCommand(sessionId: string, event: AgentSessionEvents["command"]) {
  const { action, payload, toolCallId } = event
  const gis = useGisStore.getState()
  if (action === "gis.goals.updated" && isGisList(payload, "goals")) {
    gis.setGoals(sessionId, payload.goals as never[])
    return
  }
  if (action === "gis.resources.updated" && isGisList(payload, "resources")) {
    gis.setResources(sessionId, payload.resources as never[])
    return
  }
  if (action === "gis.targets.updated" && isGisList(payload, "targets")) {
    gis.setTargets(sessionId, payload.targets as never[])
    return
  }
  if (action.startsWith("map.")) {
    gis.pushMapCommand(sessionId, { action, payload, toolCallId: toolCallId ?? null })
    return
  }
  if (!isActiveSession(sessionId)) return
  if (action.startsWith("solution.creator.")) {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("blade:solution-creator-bridge", { detail: { sessionId, action, payload } }),
      )
    }
    return
  }
  const envelope = {
    __bladeBridge: true,
    direction: "agent-to-host",
    action,
    payload,
    meta: { sessionId, ...(toolCallId ? { toolCallId } : {}), timestamp: Date.now() },
  } as const
  dispatchBladeBridge(envelope)
  postToParent(envelope)
}

export function installSessionEffects(session: AgentSession): () => void {
  const sessionId = session.sessionId
  const previewSignatures = new Map<string, string>()
  const browserRevealed = new Set<string>()
  const finishedPlanToolCalls = new Set<string>()
  const streamingAssistantTurns = new Set<string>()
  let lastMode = session.getState().mode
  let lastHistoryRevision = session.getState().historyRevision

  const seedPlanBaseline = (turns: readonly TurnProjection[]) => {
    for (const turn of turns) {
      for (const toolCall of turn.tool_calls) {
        if (isRootPlanUpdateDone(turn, toolCall)) finishedPlanToolCalls.add(toolCall.id)
      }
    }
  }

  const applyToolUiPreviews = (turn: TurnProjection) => {
    for (const block of turn.blocks) {
      if (block.type !== "tool_ui" || !block.tool_call_id || !isUiMeta(block.content)) continue
      const ui = block.content
      if (ui.target !== "preview") continue
      const target = buildToolUiPreviewTarget(ui, block.tool_call_id, sessionId)
      if (!target) continue
      const signature =
        `${target.type}:${target.content}${target.type === "resource-file" ? `:${block.tool_call_id}` : ""}`
      const appDevSession = getCachedSessionDetail(sessionId)?.solution_id === "app-dev"
      if (isAppDevApplicationPreview(ui, appDevSession)) {
        invalidate(["app-dev-preview-session", sessionId])
        invalidate(["app-dev-access-urls", sessionId])
        invalidate(["app-dev-port-inventory", sessionId])
        if (isActiveSession(sessionId)) useUiStore.getState().markRightTabUnread("vibe-preview")
        continue
      }
      if (!isActiveSession(sessionId)) continue
      if (previewSignatures.get(target.key) === signature) continue
      previewSignatures.set(target.key, signature)
      useUiStore.getState().pushArtifact(target, "system")
    }
  }

  const applyToolCallEffects = (turn: TurnProjection, source: AgentSessionEvents["turnUpdated"]["source"]) => {
    for (const toolCall of turn.tool_calls) {
      if (isRootPlanUpdateDone(turn, toolCall) && !finishedPlanToolCalls.has(toolCall.id)) {
        finishedPlanToolCalls.add(toolCall.id)
        if (source !== "reconnect_replay") sessionRegistry.bumpPlanReveal(sessionId)
      }
      if (!isActiveSession(sessionId)) continue
      if (toolCall.status === "done" || toolCall.status === "error") {
        const capture = parseCaptureResult(toolCall.result)
        if (capture) {
          useUiStore.getState().pushArtifact(
            {
              type: "capture",
              content: capture.stream_id,
              title: capture.title ?? `电脑窗口 ${capture.stream_id.slice(-6)}`,
              key: `capture:${capture.stream_id}`,
              revision: Date.now(),
              bridgeSessionId: sessionId,
            },
            "system",
          )
        }
      }
      revealBrowserPanel(toolCall)
    }
  }

  const revealBrowserPanel = (toolCall: { id: string; arguments?: string }) => {
    if (browserRevealed.has(toolCall.id)) return
    if (!isAgentBrowserToolCall(toolCall.arguments)) return
    if (isAgentBrowserShutdownToolCall(toolCall.arguments)) return
    browserRevealed.add(toolCall.id)
    useUiStore.getState().markRightTabUnread("browser")
  }

  const offs = [
    session.on("turnUpdated", ({ turn, source }) => {
      applyToolUiPreviews(turn)
      applyToolCallEffects(turn, source)
      if (turn.role === "assistant" && (turn.loop_id || "root") === "root") {
        if (turn.status === "streaming") {
          if (source === "live") streamingAssistantTurns.add(turn.turn_id)
        } else if (streamingAssistantTurns.delete(turn.turn_id)) {
          invalidate(["session-stats", sessionId])
        }
      }
    }),
    session.on("command", (event) => deliverCommand(sessionId, event)),
    session.on("workspaceChanged", (event) => {
      notifyWorkspaceFilesChanged(sessionId, event)
      if (event.workspacePath) patchSessionCaches(sessionId, { workspace_path: event.workspacePath })
    }),
    session.on("artifact", (event) => revealArtifact(sessionId, event)),
    session.on("backgroundTask", () => invalidate(["background-tasks", sessionId])),
    session.on("chatEnd", () => {
      invalidate(["context-stats", sessionId])
      invalidate(["checkpoints", sessionId])
    }),
    session.on("rewind", () => {
      invalidate(["checkpoints", sessionId])
      invalidate(["context-stats", sessionId])
    }),
    session.on("replayMismatch", (event) => {
      event.respond(window.confirm("即将转入自主模式，是否继续？") ? "continue_replay" : "keep_replay")
    }),
    session.subscribe(() => {
      const state = session.getState()
      if (state.historyRevision !== lastHistoryRevision) {
        lastHistoryRevision = state.historyRevision
        seedPlanBaseline(state.turns)
      }
      const mode = state.mode
      if (mode === lastMode) return
      lastMode = mode
      useSessionStore.getState().clearModeOverride(sessionId)
      if (mode === "planning" && isActiveSession(sessionId) && canRevealRightTab("situation")) {
        const ui = useUiStore.getState()
        ui.revealRightTab("situation")
        ui.setRightPanelCollapsed(false)
      }
    }),
  ]
  return () => {
    for (const off of offs) off()
  }
}

function isRootPlanUpdateDone(
  turn: TurnProjection,
  toolCall: TurnProjection["tool_calls"][number],
): boolean {
  return (
    (turn.loop_id || "root") === "root" &&
    toolCall.status === "done" &&
    isPlanUpdateTool({ name: toolCall.tool_name }) &&
    Boolean(parsePlanUpdate(toolCall.arguments))
  )
}
