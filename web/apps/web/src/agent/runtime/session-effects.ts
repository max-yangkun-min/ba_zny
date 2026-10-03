/**
 * 内置 Web 对每个 AgentSession 装一次的产品副作用：把会话的语义事件翻译成内置 Web 自己的界面动作
 * （React Query 失效、预览面板、GIS、宿主桥、面板未读、计划揭示）。
 *
 * 只订阅 AgentSession 的事件，不碰 socket：会话事件只由 SessionHub 消费一次（#3060 I5）。
 * 历史加载（REST）不触发这里的任何副作用；`turnUpdated.source` 区分实时更新与订阅时的服务端重发。
 */
import type { AgentSession, AgentSessionEvents, TurnProjection } from "@blade-hq/agent-client/internal"
import { isAppMirrorPopupOpen } from "../../components/app-mirror/popup-registry"
import { isPlanUpdateTool, parsePlanUpdate } from "@blade-hq/agent-react/internal"
import { isAgentBrowserShutdownToolCall, isAgentBrowserToolCall } from "../lib/agent-browser-command"
import { classifyAgentComputerLaunchOutcome, isAgentComputerToolCall } from "../lib/agent-computer-command"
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

/** 编辑器等模块订阅「工作区文件变了」（一次只有一个订阅方）。 */
export function setOnWorkspaceFilesChanged(fn: ((event: WorkspaceFilesChangedEvent) => void) | null) {
  onWorkspaceFilesChanged = fn
}

function invalidate(queryKey: readonly unknown[]) {
  void getSessionQueryClient()?.invalidateQueries({ queryKey })
}

function invalidateSessionFiles(sessionId: string, filePaths: readonly string[] | undefined) {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  // 文件已知就精确失效；否则失效这个会话下所有文件查询（预览、引用、图片共用这份缓存）。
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

/** 同一会话连续的工作区变化合并到一次处理的窗口（毫秒）。 */
const WORKSPACE_CHANGE_DEBOUNCE_MS = 150

type PendingWorkspaceChange = {
  /** 已知的变化路径；null 表示这一批里有不知道变了什么的事件，要整体刷新。 */
  paths: Set<string> | null
  workspacePath?: string
  timer: ReturnType<typeof setTimeout>
}

const pendingWorkspaceChanges = new Map<string, PendingWorkspaceChange>()

/** 工作区路径统一成「相对工作区、不带 `./` 与首尾 `/`」，根目录记作 `.`。 */
function normalizeWorkspaceDir(path: string): string {
  const trimmed = path.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
  return trimmed === "" ? "." : trimmed
}

function parentWorkspaceDir(path: string): string {
  const normalized = normalizeWorkspaceDir(path)
  const slash = normalized.lastIndexOf("/")
  return slash < 0 ? "." : normalized.slice(0, slash)
}

/**
 * 文件树按目录缓存（`["file-tree", sessionId, …, dirPath]`，最后一段是目录）。路径已知时只失效
 * 变化文件所在的目录，目录本身变化（路径以 `/` 结尾）时连同它自己；不知道变了什么时整会话失效。
 * 漏刷的兜底：一轮回复结束时文件树会整体刷新一次（FileTree 入口的 effect）。
 */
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

/**
 * 工作区文件变化：文件树、文件内容缓存、编辑器与页面级监听。
 *
 * 一次写文件通常会先后到达工具的 workspace_changed、文件轮询的 workspace:files_changed 与
 * artifact 三个事件。文件内容缓存按路径立即失效（预览要马上看到新内容）；文件树与页面级通知按
 * 会话合并 150ms 再处理，路径取并集，其中任一事件不知道变了什么就整体刷新。
 */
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
  // 与 BladeClient.buildAuthedUrl 一致：同源地址，鉴权走 cookie / token 查询参数由 client 处理。
  return sessionAuthedUrlBuilder ? sessionAuthedUrlBuilder(path) : path
}

let sessionAuthedUrlBuilder: ((path: string) => string) | null = null

/** bootstrap 时注入：把会话文件路径变成带鉴权的地址（图片、PDF 等二进制预览用）。 */
export function setSessionAuthedUrlBuilder(builder: ((path: string) => string) | null) {
  sessionAuthedUrlBuilder = builder
}

/** 智能体产出文件：只把当前会话的产物推到预览面板（保留区里的后台会话不抢面板）。 */
function revealArtifact(sessionId: string, event: AgentSessionEvents["artifact"]) {
  if (isHiddenPath(event.filePath) || !isActiveSession(sessionId)) return
  const relPath = toSessionRelativeFilePath(sessionId, event.filePath)
  if (event.kind === "updated" && event.oldString != null && event.newString != null) {
    if (resolveTextPreviewType(relPath) === "html") {
      // 局部编辑只有片段，不是可渲染的文档：用户在共享预览里接受更新时再读整份文件。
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
    if (label) title = `运行窗口捕获：${label}`
  }
  return { stream_id: streamId, title }
}

function isGisList(value: unknown, key: "goals" | "resources" | "targets"): value is Record<string, unknown[]> {
  return isRecord(value) && Array.isArray(value[key])
}

/** 智能体下发的指令：GIS 与地图指令进 GIS store，Solution 创建器走页面事件，其余交给宿主桥。 */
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
  // 以下交给宿主页面 / 当前页面的指令只来自当前会话：保留区里的后台会话不驱动当前页面
  // （旧实现只有当前会话收完整事件，行为一致）。GIS 数据按会话存放，上面照常写入。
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

/**
 * 装一个会话的副作用，返回拆除函数。每个 AgentSession 实例只装一次（session-registry 保证）。
 */
export function installSessionEffects(session: AgentSession): () => void {
  const sessionId = session.sessionId
  const previewSignatures = new Map<string, string>()
  const browserRevealed = new Set<string>()
  const computerRevealed = new Set<string>()
  /** 已知已完成的根 update_plan：历史里与回放里的只建立基线，真正实时完成的才揭示计划。 */
  const finishedPlanToolCalls = new Set<string>()
  /** 实时看到过流式中的 assistant 回合：它结束时刷新一次生成速度统计。 */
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
        // 按会话分的缓存照常失效；面板未读只给当前会话
        invalidate(["app-dev-preview-session", sessionId])
        invalidate(["app-dev-access-urls", sessionId])
        invalidate(["app-dev-port-inventory", sessionId])
        if (isActiveSession(sessionId)) useUiStore.getState().markRightPanelTabUnread("vibe-preview")
        continue
      }
      // 预览面板是全局共享的：保留区里的后台会话不往当前会话的面板里推东西（不记去重，
      // 切回来之后的下一次更新照常展示）。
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
        // 断线重连时服务端重发的缓冲是已经看过的更新：只建立基线。进入会话时首屏历史已建好基线，
        // 订阅回放里新出现的计划（运行中刚更新的）照常展开，与旧实现一致。
        if (source !== "reconnect_replay") sessionRegistry.bumpPlanReveal(sessionId)
      }
      // 以下都作用于全局共享的右侧面板：只处理当前会话（保留区里的后台会话仍在收完整事件）
      if (!isActiveSession(sessionId)) continue
      if (toolCall.status === "done" || toolCall.status === "error") {
        const capture = parseCaptureResult(toolCall.result)
        if (capture) {
          useUiStore.getState().pushArtifact(
            {
              type: "capture",
              content: capture.stream_id,
              title: capture.title ?? `运行窗口捕获 ${capture.stream_id.slice(-6)}`,
              key: `capture:${capture.stream_id}`,
              revision: Date.now(),
              bridgeSessionId: sessionId,
            },
            "system",
          )
        }
      }
      revealBrowserPanel(toolCall)
      revealComputerMirrorPanel(toolCall)
    }
  }

  /**
   * 浏览器活动只标记未读，不改变用户选中的页签。`chrome shutdown` 不触发：它的意图是关浏览器，
   * 把面板拽回来会让「关闭」不生效。去重标记放在 shutdown 判断之后——参数流式到达，前半段可能
   * 恰好是纯 shutdown，过早去重会让之后变成复合命令的参数永远不再被评估（流式与历史结果不同）。
   */
  const revealBrowserPanel = (toolCall: { id: string; arguments?: string }) => {
    if (browserRevealed.has(toolCall.id)) return
    if (!isAgentBrowserToolCall(toolCall.arguments)) return
    if (isAgentBrowserShutdownToolCall(toolCall.arguments)) return
    browserRevealed.add(toolCall.id)
    useUiStore.getState().markRightPanelTabUnread("browser")
  }

  /**
   * `computer launch` 真的启动成功才提示电脑镜像：还在跑时不下结论、不占去重；失败或结果缺失不提示；
   * 用户已把镜像拿到独立窗口里看时不抢面板标签。
   */
  const revealComputerMirrorPanel = (toolCall: {
    id: string
    arguments?: string
    status?: string
    result?: unknown
  }) => {
    if (computerRevealed.has(toolCall.id)) return
    if (!isAgentComputerToolCall(toolCall.arguments)) return
    const outcome = classifyAgentComputerLaunchOutcome(toolCall)
    if (outcome === "pending") return
    computerRevealed.add(toolCall.id)
    if (outcome === "failed" || outcome === "unknown") return
    if (isAppMirrorPopupOpen(sessionId)) return
    useUiStore.getState().markRightPanelTabUnread("app-mirror")
  }

  const offs = [
    session.on("turnUpdated", ({ turn, source }) => {
      applyToolUiPreviews(turn)
      applyToolCallEffects(turn, source)
      if (turn.role === "assistant" && (turn.loop_id || "root") === "root") {
        if (turn.status === "streaming") {
          if (source === "live") streamingAssistantTurns.add(turn.turn_id)
        } else if (streamingAssistantTurns.delete(turn.turn_id)) {
          // 生成速度只在一次请求真正完成后刷新；回放到达的增量不算
          invalidate(["session-stats", sessionId])
        }
      }
    }),
    session.on("command", (event) => deliverCommand(sessionId, event)),
    session.on("workspaceChanged", (event) => {
      notifyWorkspaceFilesChanged(sessionId, event)
      if (event.workspacePath) patchSessionCaches(sessionId, { workspace_path: event.workspacePath })
    }),
    // artifact:* 到达时 AgentSession 已经先发了一次 workspaceChanged（带文件路径），这里只管预览面板。
    session.on("artifact", (event) => revealArtifact(sessionId, event)),
    session.on("backgroundTask", () => invalidate(["background-tasks", sessionId])),
    session.on("chatEnd", () => {
      invalidate(["context-stats", sessionId])
      // 每轮结束都可能多出一个检查点；回溯 / 分支弹层关着时没有观察者，这里标记失效，下次打开重拉。
      invalidate(["checkpoints", sessionId])
    }),
    session.on("rewind", () => {
      invalidate(["checkpoints", sessionId])
      // 回到早先的检查点后生效的历史变短，上下文用量跟着变；用量不轮询，只能在这里失效。
      invalidate(["context-stats", sessionId])
    }),
    session.on("replayMismatch", (event) => {
      event.respond(window.confirm("即将转入自主模式，是否继续？") ? "continue_replay" : "keep_replay")
    }),
    session.subscribe(() => {
      const state = session.getState()
      if (state.historyRevision !== lastHistoryRevision) {
        // 历史窗口落地（进入会话、运行结束 / 重连对账）：里面已完成的计划只建立基线，不算实时更新。
        lastHistoryRevision = state.historyRevision
        seedPlanBaseline(state.turns)
      }
      const mode = state.mode
      if (mode === lastMode) return
      lastMode = mode
      // 服务端模式变了：用户之前手选的「下一条消息的模式」作废，以服务端为准（后写者生效）。
      useSessionStore.getState().clearModeOverride(sessionId)
      // 进入规划模式时把当前会话的右侧面板切到「态势」。
      if (mode === "planning" && isActiveSession(sessionId)) {
        const ui = useUiStore.getState()
        ui.setActiveRightTab("situation")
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
