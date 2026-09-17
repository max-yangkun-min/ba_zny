import { toReplaySnapshot, type BladeClient } from "@blade-hq/agent-client"
import { isAgentBrowserShutdownToolCall, isAgentBrowserToolCall } from "../lib/agent-browser-command"
import { classifyAgentComputerLaunchOutcome, isAgentComputerToolCall } from "../lib/agent-computer-command"
import { isAppMirrorPopupOpen } from "../../components/app-mirror/popup-registry"
import { contentPreview } from "../lib/chat"
import { dispatchBladeBridge, postToParent } from "../lib/parent-bridge"
import { revealWorkspaceArtifact } from "../lib/artifact-reveal"
import { toSessionRelativeFilePath } from "../lib/session-file-preview"
import {
  endLoopResponse,
  recordStreamTokens,
  resetTurnTokens,
  takeEstimatedTokens,
} from "../../lib/token-speed"
import { isAppDevApplicationPreview, isUiMeta } from "../lib/ui-meta"
import {
  acceptedPostChatFollowupCompletesLatestRun,
  acknowledgeTurnEvents,
  AuthBusyReconnect,
  buildToolUiCardKey,
  ClientProjectionBuilder,
  hasChatRunEvent,
  isSessionQueueSnapshot,
  parseQueueAck,
  type QueueOperationResult,
  type RawEvent,
  resolveToolUiCardContent,
} from "@blade-hq/agent-client"
import type { MessageContent, ToolBridgeContent } from "../schemas/message"
import type { ContentBlock, PatchEnvelope, TurnProjection } from "../schemas/projection"
import type { SessionStatus } from "../schemas/session"
import { useAuthStore } from "../stores/auth-store"
import { useCardStateStore } from "../stores/card-state-store"
import { useChatStore } from "../stores/chat-store"
import { useConnectionStore } from "../stores/connection-store"
import { useRuntimeStore } from "../stores/runtime-store"
import {
  invalidateHomeSidebarSessions,
  recordLiveTurnRevision,
  setOnSessionChange,
  useSessionStore,
} from "../stores/session-store"
import { useGisStore } from "../stores/gis-store"
import { useTaskStore } from "../stores/task-store"
import { useUiBridgeStore } from "../stores/ui-bridge-store"
import { type PreviewTarget, useUiStore } from "../stores/ui-store"
import {
  isSocketConnectionHeld,
  onSocketConnectionReleased,
} from "./startup-connection-gate"
import { agentSocket, setAgentSocket } from "./socket-state"
import {
  isTaskEndNotificationType,
  loadTaskNotificationPrefs,
  setTaskNotificationIdentity,
  notifyTaskEvent,
  type TaskNotifyKind,
} from "./task-notification"
import { isPlanUpdateTool, parsePlanUpdate } from "../components/chat/PlanUpdateBlock"

type QueryClientLike = {
  invalidateQueries: (
    options:
      | { queryKey: readonly unknown[] }
      | { predicate: (query: { queryKey: readonly unknown[] }) => boolean },
  ) => Promise<unknown>
}

type WorkspaceFilesChangedEvent = {
  sessionId: string
  filePath?: string
  workspacePath?: string
}

let fallbackClientRequestSequence = 0

/** 队列命令的 ack 超时；与 agent-client 的 QUEUE_ACK_TIMEOUT_MS 对齐。 */
const QUEUE_ACK_TIMEOUT_MS = 10_000
/** 队列命令传输失败后的兜底文案。 */
const QUEUE_REQUEST_FAILED_MESSAGE = "队列操作失败，请检查网络后重试"

function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  fallbackClientRequestSequence += 1
  return `web-${Date.now()}-${fallbackClientRequestSequence}`
}

type SystemNotification = {
  notification_type?: string
  title?: string
  detail?: string | null
  status?: "info" | "running" | "done" | "error" | string
  metadata?: Record<string, unknown>
}

type ArtifactEvent = {
  file_path: string
  content_type: string
  title: string
  content: string
  old_string?: string
  new_string?: string
  session_id?: string
}

type BackgroundTaskEvent = {
  id?: string
  task_id?: string
  command?: string
  description?: string
  status?: string
  exit_code?: number | null
  elapsed_seconds?: number
  output_lines_count?: number
  output_preview?: string[]
}

type BackgroundCompletedEvent = {
  task_ids?: string[]
  count?: number
  tasks?: BackgroundTaskEvent[]
  session_id?: string
}

type CaptureFrameEvent = {
  type?: "daemon:capture_frame"
  stream_id?: string
  session_id?: string
  seq?: number
  timestamp?: number
  mime?: string
  width?: number
  height?: number
  data_base64?: string
}

type CaptureStoppedEvent = {
  type?: "daemon:capture_stopped"
  stream_id?: string
  session_id?: string
  reason?: string
}

type SessionPatchEnvelope = PatchEnvelope & { session_id?: string }

type AgentBoardBoardTaskChangedEvent = {
  // biome-ignore lint/suspicious/noExplicitAny: app code validates project-specific payloads.
  [key: string]: any
}

type AgentBoardFileOpEvent = {
  project_id: number
  session_id: string
  tool_call_id?: string | null
  action: string
  file_path: string
  description?: string | null
  content_preview?: string | null
  final_content?: string | null
  content_delta?: boolean | null
  is_final?: boolean | null
  created_at: string
}

const OOM_MESSAGE = "沙盒内存使用超出限制，已自动重启。如果经常触发，可以联系管理员调整额度。"

function invalidateSessionCheckpoints(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["checkpoints", sessionId] })
}

function invalidateFileTree(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
}


function invalidateBackgroundTasks(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["background-tasks", sessionId] })
}

function invalidateSkillStats(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["skill-stats", sessionId] })
}

function invalidateSessionSkills(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] })
}

let sessionListRefreshPromise: Promise<void> | null = null
let sessionListRefreshQueued = false
let sessionListRefreshQueuedIncludeStore = false

function isHomeSessionListRoute() {
  const pathname = (globalThis as { location?: { pathname?: string } }).location?.pathname
  return pathname === "/" || pathname === "/chat"
}

async function refreshSessionListsOnce(includeStore = true) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  await Promise.all([
    includeStore ? useSessionStore.getState().fetchAllSessions().catch(() => undefined) : undefined,
    queryClient
      ?.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
      .catch(() => undefined),
    queryClient
      ?.invalidateQueries({ queryKey: ["sessions", "mobile-drawer"] })
      .catch(() => undefined),
    queryClient
      ?.invalidateQueries({ queryKey: ["chat-groups"] })
      .catch(() => undefined),
  ])
}

/** 已经据此失效过会话列表的看板任务会话，避免每次卡片状态变化都重拉。 */
const seenBoardTaskSessions = new Set<string>()

function refreshSessionLists(includeStore = true) {
  if (sessionListRefreshPromise) {
    sessionListRefreshQueued = true
    sessionListRefreshQueuedIncludeStore ||= includeStore
    return
  }

  const run = async () => {
    do {
      sessionListRefreshQueued = false
      const shouldIncludeStore = includeStore || sessionListRefreshQueuedIncludeStore
      sessionListRefreshQueuedIncludeStore = false
      await refreshSessionListsOnce(shouldIncludeStore)
    } while (sessionListRefreshQueued)
  }
  sessionListRefreshPromise = run().finally(() => {
    sessionListRefreshPromise = null
  })
}

/**
 * ship-attack v2：首次 skill 绑定后，`GET /api/sessions/:id` 返回的
 * `primary_skill_snapshot` 从 null 变为 skill 配置快照。useSessionSkillMeta
 * 依赖这份 detail 驱动 StageStepBar / useStepManifestView / 并行控件等；
 * 仅 patch sessions 列表（名字）而不失效 detail 缓存，前端会看到改名但
 * 阶段栏/骨架直到下一次 refetch 才出现。此 helper 触发 detail 重新获取。
 */
function invalidateSessionDetail(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["session-detail", sessionId] })
}

function invalidateAppDevPreview(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["app-dev-preview-session", sessionId] })
  void queryClient.invalidateQueries({ queryKey: ["app-dev-access-urls", sessionId] })
  void queryClient.invalidateQueries({ queryKey: ["app-dev-port-inventory", sessionId] })
}

function invalidateContextStats(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["context-stats", sessionId] })
}

let onWorkspaceFilesChanged: ((event: WorkspaceFilesChangedEvent) => void) | null = null

const captureFrameCache = new Map<string, CaptureFrameEvent>()

export function getCaptureFrame(streamId: string): CaptureFrameEvent | null {
  return captureFrameCache.get(streamId) ?? null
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
    const app = (windowInfo as { app?: unknown }).app
    const windowTitle = (windowInfo as { title?: unknown }).title
    const label = [app, windowTitle]
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .join(" · ")
    if (label) title = `运行窗口捕获：${label}`
  }
  return { stream_id: streamId, title }
}

/**
 * 把一批事件里输出的文本片段折成 token 数喂进实时窗口。
 *
 * 只统计真正在解码的片段：正文、思考、以及工具调用的参数都是模型逐块吐出来
 * 的输出，服务端的 `completion_tokens` 也把三者都算进去。工具执行本身不是
 * 解码，不进这里——`llm:response:done` 会把批次起点清掉，那段等待自然被排除。
 */
/**
 * 按一批事件里的 `loop:turn` 更新"该 loop 当前在哪一段"。
 *
 * 重放批也要跑：断线期间如果下一轮响应已经开始，它的 `loop:turn` 只在重放缓冲
 * 里；不更新的话映射会停在被中断的那一段，重连后真实 delta 与 reset 都会被
 * 记到旧的段上——那时一次重试会删掉旧段的有效样本。
 */
function applyTurnBoundaries(sessionId: string, events: RawEvent[]): void {
  for (const event of events) {
    if (event.type !== "loop:turn") continue
    const loopName = typeof event.payload?.loop_name === "string" ? event.payload.loop_name : ""
    const id = typeof event.payload?.turn_id === "string" ? event.payload.turn_id : ""
    if (!id) continue
    currentTurnIdByLoop.set(`${sessionId}\u0001${loopName}`, id)
  }
}

/**
 * 各会话里每个 loop 当前正在产出的 turn_id。
 *
 * 只有 `loop:turn` 带 `turn_id`（见 `core/runtime/loop.py`：delta / reset /
 * done 都只带 `loop_name`），所以要在收到它时把映射记下来，后面的 delta 才
 * 能知道自己属于哪一段。留着不清理：同一个 loop 上后一次请求会用 `loop:turn`
 * 覆盖它，旧值自然过期。
 */
const currentTurnIdByLoop = new Map<string, string>()

/** 某一批里刚见到的 `loop:turn`，本批要按它把 turn key 解析出来。 */
function turnKeyFor(sessionId: string, loopName: string, batchTurns: Map<string, string>): string {
  return batchTurns.get(loopName) ?? currentTurnIdByLoop.get(`${sessionId}\u0001${loopName}`) ?? loopName
}

function recordStreamTokensFromEvents(sessionId: string, events: RawEvent[]): void {
  // 先按事件类型把片段拼起来再估算，不能逐片段估完再相加：`estimateTokenCount`
  // 内部会 ROUND，拉丁文按 4 字符≈1 token 折算，单字符片段的商是 0.25、四舍五入
  // 成 0。provider 逐字符吐拉丁文时（8 个单字符片段）逐个估会得到 0，而把
  // "abcdefgh" 当一整段估是 2——显示出来的速度会变成"取决于分片边界"。
  // 按 **turn** 分桶，不是按 loop：同一个 loop 上会有多次模型请求，而
  // `llm:stream:reset` 清的是它所属那一次的输出（投影层按 `loop:turn` 建 state，
  // reset 只 `state.blocks = []` 当前 turn）。按 loop 分的话，一次重试会把该
  // loop 上一次已完成响应的有效吞吐一起撤掉——那些 token 真实产出过。
  //
  // 键取 `loop:turn` 的 `turn_id`（每次模型请求一个；只有它带这个字段），
  // 见 `turnKeyFor`。
  const perTurn = new Map<string, Map<string, string>>()
  /**
   * 把一段已累计的片段结算进窗口（按段分别记），并清空桶。
   *
   * `done` 要"到此为止"：同一批里它之后可能还有新一段 delta
   * （工具很快、服务端 200ms 一批就会把上一次响应与下一响应装进同一批）。
   * 攒到最后统一结算的话，新一段会拿上一段的起点算跨度——那段等待本该排除；
   * 而且结算完自己的起点又被清掉，后续批只能退回人工的 100ms 兜底。
   *
   * `reset` 不走这里：那一段整个作废，直接在遇到它时就地丢掉（见主循环）。
   */
  const flushSegments = (onlyTurnKey?: string) => {
    if (perTurn.size === 0) return
    const now = Date.now()
    for (const [turnKey, bucket] of [...perTurn]) {
      // 边界只属于它那一轮：root 与子智能体并行时，一批里可能是
      // "child delta → root 的 done → child delta"，把 child 也一起结算的话，
      // child 那两段会被拆成两个同时间戳的批，后一段退回 100ms 兜底——一个
      // 与它无关的 root 边界会拉低 child 的读数，还取决于跨 loop 的事件顺序。
      if (onlyTurnKey !== undefined && turnKey !== onlyTurnKey) continue
      let turnTokens = 0
      for (const [type, text] of bucket) {
        // 零头按"会话 + turn + 类型"跨批次攒：服务端周期性 flush，一次可能只带
        // 一两个字符，各自取整会一路得 0。累计与取整的口径都在 lib/token-speed 里。
        turnTokens += takeEstimatedTokens(`${sessionId}\u0001${turnKey}\u0001${type}`, text)
      }
      // 凑不出整 token 也一样要调：这批文本确实到达了，零头的起点得跟着它定下来，
      // 否则下一次凑整只能从更晚的一批起算。`tokens <= 0` 时它只记起点。
      recordStreamTokens(sessionId, turnKey, turnTokens, now)
      perTurn.delete(turnKey)
    }
  }
  // 按事件顺序在线解析 turn：**不能**先整批扫一遍 `loop:turn`。同一批里可能是
  // "turn A 的收尾 delta → A 的 done → turn B 的 loop:turn"，预先应用 B 的话，
  // A 的尾巴会被记进 B 的窗口——B 若随后重试，那段有效吞吐就跟着被撤掉。
  const batchTurns = new Map<string, string>()
  for (const event of events) {
    const loopName = typeof event.payload?.loop_name === "string" ? event.payload.loop_name : ""
    // 只有 `loop:turn` 带 `turn_id`（`core/runtime/loop.py` 的 emit 就是这样），
    // 收到它就切换该 loop 的当前段；其余事件按当前段归属。
    if (event.type === "loop:turn") {
      const id = typeof event.payload?.turn_id === "string" ? event.payload.turn_id : ""
      if (id) {
        batchTurns.set(loopName, id)
        currentTurnIdByLoop.set(`${sessionId}\u0001${loopName}`, id)
      }
      continue
    }
    const turnKey = turnKeyFor(sessionId, loopName, batchTurns)
    // 同一个 loop 上会有多次模型请求：`core/runtime/loop.py` 在工具执行之前、
    // 下一个 turn 之前发这个事件。它是"这一轮请求的输出结束了"，不是"作废"——
    // 先结算已累计的片段（它们属于这一轮），再清该段的批次起点，让下一段
    // 不会把工具执行与首 token 等待算成解码时间。
    if (event.type === "llm:response:done") {
      flushSegments(turnKey)
      endLoopResponse(sessionId, turnKey)
      continue
    }
    // provider 重试：这一段输出作废（投影层清掉当前 turn 已产出的文本块），
    // 已累计的也要一起作废。按事件顺序处理而不是先整体扫一遍——reset 与随后的
    // delta 可能同批，顺序决定谁作废谁。
    if (event.type === "llm:stream:reset") {
      // 这段输出作废，不结算；该段已累计的片段、已进窗口的 token、零头与
      // 批次起点全部丢掉。**立刻**丢，不能攒到批末：同一批里 reset 之后
      // 还会有重试成功的 delta，先记进窗口再被批末的清理一起删掉，那批有效
      // 输出就白记了（读数直接掉到"还没攒够"）。
      perTurn.delete(turnKey)
      resetTurnTokens(sessionId, turnKey)
      continue
    }
    if (
      event.type !== "llm:content:delta" &&
      event.type !== "llm:thinking:delta" &&
      event.type !== "llm:tool_call:arguments:delta" &&
      event.type !== "llm:tool_call:created"
    ) {
      continue
    }
    // 回放模式（`_replay_assistant_message`）逐块重发历史正文，块间 `await
    // asyncio.sleep(0.35 / speed)`——它带的是**事件级** `replayed`，不是订阅
    // 重放那层订阅级标记，所以会混在实时 envelope 里进来。不排除的话回放内容
    // 会被当成新解码的 token，显示的"实时"速度随回放倍速变化（1x 慢、5x 快），
    // 而那根本不是模型解码速度。
    if (event.payload?.replayed === true) continue
    // 工具调用的参数也是模型逐块解码出来的（`_on_tool_call_created` 把
    // `arguments_delta` 一份一份发出来），服务端的 `completion_tokens` 同样
    // 把它计进去。不算的话，只回工具调用的轮次完全没有读数，混合轮次也会偏低。
    //
    // 两种载荷二选一：有增量时发 `arguments:delta`（带 `arguments_delta`），
    // 没有增量时才发 `tool_call:created`（完整参数在 `function.arguments`）。
    // 按同一个类型桶累计即可，不必区分——它们不会同时出现。
    if (event.type === "llm:tool_call:created") {
      const fn = event.payload?.function
      const args = (fn as { arguments?: unknown } | undefined)?.arguments
      if (typeof args !== "string") continue
      const bucket = perTurn.get(turnKey) ?? new Map<string, string>()
      bucket.set(event.type, (bucket.get(event.type) ?? "") + args)
      perTurn.set(turnKey, bucket)
      continue
    }
    if (event.type === "llm:tool_call:arguments:delta") {
      const args = event.payload?.arguments_delta
      if (typeof args !== "string") continue
      const bucket = perTurn.get(turnKey) ?? new Map<string, string>()
      bucket.set(event.type, (bucket.get(event.type) ?? "") + args)
      perTurn.set(turnKey, bucket)
      continue
    }
    const content = event.payload?.content
    if (typeof content !== "string") continue
    const bucket = perTurn.get(turnKey) ?? new Map<string, string>()
    bucket.set(event.type, (bucket.get(event.type) ?? "") + content)
    perTurn.set(turnKey, bucket)
  }
  flushSegments()
}

export function setOnWorkspaceFilesChanged(
  fn: ((event: WorkspaceFilesChangedEvent) => void) | null,
) {
  onWorkspaceFilesChanged = fn
}

function invalidateSessionFiles(sessionId: string, filePath?: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  // 单个文件已知就精确 invalidate；否则 predicate 匹配该 session 下所有 session-file
  // 查询，覆盖 ExplanationContent / FilePreviewDialog / QuoteButton 等共享同一 cache 的场景。
  if (filePath) {
    void queryClient.invalidateQueries({ queryKey: ["session-file", sessionId, filePath] })
    void queryClient.invalidateQueries({ queryKey: ["session-image", sessionId, filePath] })
    return
  }
  void queryClient.invalidateQueries({
    predicate: (query) => {
      const [root, sid] = query.queryKey as unknown[]
      return (
        (root === "session-file" || root === "session-image") &&
        sid === sessionId
      )
    },
  })
}

function notifyWorkspaceFilesChanged(
  sessionId: string,
  filePath?: string,
  workspacePath?: string,
) {
  invalidateFileTree(sessionId)
  invalidateSessionFiles(sessionId, filePath)
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<WorkspaceFilesChangedEvent>("blade:workspace-files-changed", {
        detail: { sessionId, filePath, workspacePath },
      }),
    )
  }
  onWorkspaceFilesChanged?.({ sessionId, filePath })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function extractModeFromBlocks(blocks: ContentBlock[]): string | null {
  const modeBlock = blocks.find((block) => block.type === "mode_change")
  if (modeBlock && isRecord(modeBlock.content) && typeof modeBlock.content.to === "string") {
    return modeBlock.content.to
  }
  return null
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== "string") return null
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

// ASCII keywords use \b; the Chinese keyword 退出码 cannot rely on \b (CJK
// chars are non-word in the JS regex engine), so 137 is anchored with (?!\d)
// on both ends to avoid false positives on numbers like 1370.
const OOM_KEYWORDS_RE = /(?:\b(?:exit_code|ExitedWith|exited with)|退出码)\D*(?<!\d)137(?!\d)/i

function isOomText(value: unknown): boolean {
  return typeof value === "string" && OOM_KEYWORDS_RE.test(value)
}

function isOomResult(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((part) => isOomResult(part))
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    if (record.exit_code === 137) return true
    if (typeof record.text === "string" && isOomText(record.text)) return true
    if (typeof record.content === "string" && isOomText(record.content)) return true
    return false
  }
  if (typeof value === "string") {
    const parsed = parseJsonRecord(value)
    if (parsed?.exit_code === 137) return true
    return isOomText(value)
  }
  return false
}

function hasAuthenticatedSession(client: BladeClient) {
  if (hasTokenValue(resolveClientToken(client))) return true
  const { token, socketAuthToken, user } = useAuthStore.getState()
  return Boolean(hasTokenValue(token) || hasTokenValue(socketAuthToken) || user)
}

function resolveClientToken(client: BladeClient): string | null | undefined {
  const token = client.options.token
  return typeof token === "function" ? token() : token
}

function hasTokenValue(token: string | null | undefined): boolean {
  return typeof token === "string" && token.trim() !== ""
}

function resolveArtifactType(contentType: string): PreviewTarget["type"] {
  const normalized = contentType.trim().toLowerCase()
  if (
    normalized === "markdown" ||
    normalized === "md" ||
    normalized === "text/markdown" ||
    normalized === "text/x-markdown"
  ) {
    return "markdown"
  }
  if (normalized === "html" || normalized === "text/html") {
    return "html"
  }
  if (normalized === "url" || normalized === "text/uri-list") {
    return "url"
  }
  if (normalized === "pdf" || normalized === "application/pdf") {
    return "pdf"
  }
  if (
    normalized === "docx" ||
    normalized === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx"
  }
  if (
    normalized === "excel" ||
    normalized === "xlsx" ||
    normalized === "xls" ||
    normalized === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    normalized === "application/vnd.ms-excel"
  ) {
    return "excel"
  }
  if (
    normalized === "pptx" ||
    normalized === "ppt" ||
    normalized === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    normalized === "application/vnd.ms-powerpoint" ||
    normalized === "application/vnd.ms-powerpoint.presentation.macroenabled.12"
  ) {
    return "ppt"
  }
  if (normalized === "csv" || normalized === "text/csv") {
    return "csv"
  }
  if (normalized === "image" || normalized.startsWith("image/")) {
    return "image"
  }
  return "file"
}

function buildToolPreviewSignature(content: string, type: PreviewTarget["type"]) {
  return `${type}:${content}`
}

function isToolBridgeContent(value: unknown): value is ToolBridgeContent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { action?: unknown }).action === "string"
  )
}

function isGisGoalListPayload(value: unknown): value is { goals: unknown[] } {
  return isRecord(value) && Array.isArray(value.goals)
}

function isGisResourceListPayload(value: unknown): value is { resources: unknown[] } {
  return isRecord(value) && Array.isArray(value.resources)
}

function sessionStatusFromChatEnd(
  status: string | undefined,
): SessionStatus {
  if (status === "paused") return "waiting_for_input"
  if (status === "interrupted") return "interrupted"
  if (status === "failed") return "failed"
  return "completed"
}

const WORKFLOW_EVENT_TYPES = new Set([
  "workflow:run:start",
  "workflow:step",
  "workflow:log",
  "workflow:run:end",
])

/** 后端把工作流运行的步骤/日志作为 raw 事件塞进 turn:events 批次(见 bridge.py 白名单);
 * projectionBuilder 只管 turn 投影,这些按 run_id 聚合的事件单独喂进 chat-store 的
 * workflowRuns slice,供「工作流运行块」渲染。 */
function applyWorkflowEvents(sessionId: string, events: RawEvent[]) {
  for (const event of events) {
    if (!WORKFLOW_EVENT_TYPES.has(event.type)) continue
    useChatStore
      .getState()
      .applyWorkflowEvent(sessionId, event.type, (event.payload ?? {}) as Record<string, unknown>)
  }
}

function markStartedRuns(sessionId: string, events: RawEvent[]) {
  for (const event of events) {
    if (event.type !== "chat:start") continue
    useChatStore.getState().markBackendRunStarted(sessionId)
  }
}

function extractTerminalChatEndStatus(events: RawEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== "chat:end") continue
    const status = event.payload?.status
    return typeof status === "string" ? status : "completed"
  }
  return null
}

function isGisTargetListPayload(value: unknown): value is { targets: unknown[] } {
  return isRecord(value) && Array.isArray(value.targets)
}

function buildToolBridgeDeliveryKey(sessionId: string, turn: TurnProjection, block: ContentBlock) {
  const content = isToolBridgeContent(block.content) ? block.content : null
  const action = content?.action ?? ""
  let payloadKey = ""
  try {
    payloadKey = JSON.stringify(content?.payload ?? null)
  } catch {
    payloadKey = String(content?.payload ?? "")
  }
  return [sessionId, block.tool_call_id ?? turn.id, action, payloadKey].join("\u0000")
}

const internalStreamTokenPreferences = new WeakMap<BladeClient, boolean>()

export class AgentSocket {
  // The protocol socket is strongly typed in client/socket.ts; this bridge accepts
  // legacy event payloads while stores finish moving to generated payload shapes.
  // biome-ignore lint/suspicious/noExplicitAny: event bridge normalizes mixed legacy payloads.
  private socket: any
  private subscribedSession: string | null = null
  private readonly attachedSessions = new Set<string>()
  private readonly previewArtifactsByToolCall = new Map<string, string>()
  private readonly deliveredBridgeKeys = new Set<string>()
  private readonly pendingReplayMessages = new Map<string, MessageContent>()
  private readonly pendingReplayModes = new Map<string, string | undefined>()
  private readonly pendingReplayKbIds = new Map<string, number[] | undefined>()
  private readonly oomNotifiedKeys = new Set<string>()
  private readonly finishedPlanToolCalls = new Set<string>()
  private readonly browserRevealedToolCalls = new Set<string>()
  private readonly computerMirrorRevealedToolCalls = new Set<string>()
  private readonly pendingTurnPatches = new Map<string, Map<string, SessionPatchEnvelope>>()
  private readonly joinedSessions = new Map<string, boolean>()
  private readonly requestedJoins = new Set<string>()
  private readonly pendingJoins = new Map<string, Promise<void>>()
  private readonly pendingInitialBaselines = new Map<string, Promise<void>>()
  /** 断线后等待重新订阅应答的会话；服务端在应答前发送的 replay 不算实时更新。 */
  private readonly reconnectingSessions = new Set<string>()
  private readonly recentChatEndAt = new Map<string, number>()
  /** `awaitingFollowup` 的兜底超时——追问建议是后端另起的一次独立 LLM
   * 调用，万一这一轮压根不会有追问（比如中途改了产品逻辑、或者那次调用
   * 出错又没有对应的失败信号），不能让"正在生成追问建议"的提示永远挂着，
   * 那样就从"看起来卡死"变成了真的卡死。 */
  private readonly awaitingFollowupTimeouts = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pendingChatRequestIds = new Map<string, string>()
  private readonly boardProjectRefCounts = new Map<number, number>()
  private readonly chatRoomRefCounts = new Map<string, number>()
  private frontendTelemetryCounter = 0
  private patchFlushHandle: number | ReturnType<typeof globalThis.setTimeout> | null = null
  private patchFlushCancel: (() => void) | null = null
  private readonly projectionBuilder = new ClientProjectionBuilder()
  private readonly authBusyReconnect = new AuthBusyReconnect()
  private streamTokens: boolean
  private desiredStreamTokens: boolean
  /** 启动门控扣住期间只记录「需要连接」，不真的建连接。 */
  private startupGateHeld = isSocketConnectionHeld()
  private connectDeferred = false
  private detachStartupGate: (() => void) | null = null
  private detachNotificationIdentity: (() => void) | null = null

  private syncNotificationIdentity() {
    if (this.startupGateHeld) return
    const userId = useAuthStore.getState().user?.id
    // Extension hosts own authentication outside auth-store and rebuild this
    // bridge on logout/server changes. The bridge is their identity boundary.
    setTaskNotificationIdentity(hasAuthenticatedSession(this.client) ? userId ?? this : null)
    void loadTaskNotificationPrefs()
  }

  constructor(private client: BladeClient) {
    this.streamTokens = internalStreamTokenPreferences.get(client) ?? true
    this.desiredStreamTokens = this.streamTokens
    this.socket = client.socket()
    this._bindStoreHandlers()
    this._bindConnectionHandlers()
    // Wire session changes to socket subscriptions
    setOnSessionChange((sessionId) => {
      if (sessionId) {
        this.subscribe(sessionId)
        return
      }
      this.unsubscribe()
    })
    this.detachNotificationIdentity = useAuthStore.subscribe((state, previous) => {
      if (state.user?.id === previous.user?.id) return
      this.attachedSessions.clear()
      this.syncNotificationIdentity()
    })
    this.syncNotificationIdentity()
    // Cookie 认证的会话只有 user、没有持久 bearer token，两种都算已认证。
    if (this.startupGateHeld) {
      this.detachStartupGate = onSocketConnectionReleased(() => this.openStartupGate())
    }
    if (hasAuthenticatedSession(this.client)) {
      this._requestConnect()
    } else {
      useConnectionStore.getState().markDisconnected()
    }
  }

  /**
   * 请求建立连接。启动门控还没打开时只登记需求——身份确认后门控打开会补一次连接，
   * 避免「构造器用旧 token 连一次、认证完成又重连一次」的两次握手。
   */
  private _requestConnect() {
    if (this.startupGateHeld) {
      this.connectDeferred = true
      useConnectionStore.getState().markDisconnected()
      return
    }
    useConnectionStore.getState().markConnecting()
    this.socket.connect()
  }

  private openStartupGate() {
    this.startupGateHeld = false
    this.syncNotificationIdentity()
    this.detachStartupGate?.()
    this.detachStartupGate = null
    if (!this.connectDeferred) return
    this.connectDeferred = false
    if (this.socket.connected || this.socket.active) return
    if (!hasAuthenticatedSession(this.client)) return
    useConnectionStore.getState().markConnecting()
    this.socket.connect()
  }

  private _ensureConnected() {
    if (this.socket.connected || this.socket.active || this.authBusyReconnect.pending) {
      return
    }
    if (!hasAuthenticatedSession(this.client)) {
      return
    }
    this._requestConnect()
  }

  private _resolveSessionId(data?: { session_id?: string | null }): string | null {
    return data?.session_id ?? this.subscribedSession
  }

  private _reportFrontendTelemetry(event: string, latencyMs: number) {
    this.frontendTelemetryCounter += 1
    if (latencyMs < 16 && this.frontendTelemetryCounter % 20 !== 0) {
      return
    }
    void this.client
      .json("POST", "/api/observability/frontend", {
        event,
        latency_ms: latencyMs,
      })
      .catch(() => undefined)
  }

  private _queueTurnPatch(sessionId: string, patch: SessionPatchEnvelope) {
    let sessionPatches = this.pendingTurnPatches.get(sessionId)
    if (!sessionPatches) {
      sessionPatches = new Map()
      this.pendingTurnPatches.set(sessionId, sessionPatches)
    }
    const current = sessionPatches.get(patch.turn_id)
    if (!current || patch.sequence >= current.sequence) {
      sessionPatches.set(patch.turn_id, patch)
    }
    this._scheduleTurnPatchFlush()
  }

  private _scheduleTurnPatchFlush() {
    if (this.patchFlushHandle != null) return

    const flush = () => {
      this.patchFlushHandle = null
      this.patchFlushCancel = null
      this._flushPendingTurnPatches()
    }

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      const handle = window.requestAnimationFrame(flush)
      this.patchFlushHandle = handle
      this.patchFlushCancel = () => window.cancelAnimationFrame(handle)
      return
    }

    const handle = globalThis.setTimeout(flush, 33)
    this.patchFlushHandle = handle
    this.patchFlushCancel = () => globalThis.clearTimeout(handle)
  }

  private _flushPendingTurnPatches(sessionId?: string) {
    const sessions: Array<[string, Map<string, SessionPatchEnvelope>]> =
      sessionId === undefined
        ? [...this.pendingTurnPatches.entries()]
        : this.pendingTurnPatches.has(sessionId)
          ? [[sessionId, this.pendingTurnPatches.get(sessionId)!]]
          : []

    if (sessionId === undefined) {
      this.pendingTurnPatches.clear()
    } else {
      this.pendingTurnPatches.delete(sessionId)
    }

    for (const [targetSessionId, patchesByTurn] of sessions) {
      const patches = [...patchesByTurn.values()].sort((left, right) => left.sequence - right.sequence)
      const startedAt = performance.now()
      for (const patch of patches) {
        const applied = useChatStore.getState().applyTurnPatch(targetSessionId, patch)
        if (!applied) continue
        recordLiveTurnRevision(targetSessionId, patch.turn_id)
        const turn = patch.data.turn
        if (!turn) continue
        const mode = extractModeFromBlocks(turn.blocks)
        if (mode === "planning" || mode === "executing") {
          useSessionStore.getState().setMode(targetSessionId, mode)
        }
        this._applyProjectionSideEffects(targetSessionId, turn)
      }
      this._reportFrontendTelemetry("turn_patch_apply", performance.now() - startedAt)
    }

    if (this.pendingTurnPatches.size === 0 && this.patchFlushCancel) {
      this.patchFlushCancel()
      this.patchFlushHandle = null
      this.patchFlushCancel = null
    }
  }

  private _bindStoreHandlers() {
    const s = this.socket

    const applyTurn = (sessionId: string, turn: TurnProjection) => {
      this._flushPendingTurnPatches(sessionId)
      recordLiveTurnRevision(sessionId, turn.turn_id)
      useChatStore.getState().upsertTurn(sessionId, turn)
      invalidateContextStats(sessionId)
      const mode = extractModeFromBlocks(turn.blocks)
      if (mode === "planning" || mode === "executing") {
        useSessionStore.getState().setMode(sessionId, mode)
      }
      this._applyProjectionSideEffects(sessionId, turn)
    }

    s.on("turn:start", (data: TurnProjection & { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      if (!useChatStore.getState().isStreaming[sessionId]) {
        useSessionStore.getState().updateSessionStatus(sessionId, "running")
        useChatStore.getState().setStreaming(sessionId, true)
      }
      applyTurn(sessionId, data)
    })

    s.on("turn:patch", (data: PatchEnvelope & { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      if (!useChatStore.getState().isStreaming[sessionId]) {
        useSessionStore.getState().updateSessionStatus(sessionId, "running")
        useChatStore.getState().setStreaming(sessionId, true)
      }
      if (data.data.workspace_changed) {
        const workspacePath = data.data.workspace_changed.workspace_path
        notifyWorkspaceFilesChanged(sessionId, undefined, workspacePath)
        if (workspacePath) {
          useSessionStore.getState().patchSession(sessionId, {
            workspace_path: workspacePath,
          })
        }
      }
      this._queueTurnPatch(sessionId, data)
    })

    s.on("turn:end", (data: TurnProjection & { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      applyTurn(sessionId, data)
    })

    s.on("turn:timing", (data: {
      session_id?: string
      loop_name?: string
      turn_id?: string
      first_token_delivery_ms?: number
    }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      const existingTurns = useChatStore.getState().turns[sessionId]
      if (existingTurns?.length) {
        this.projectionBuilder._seedTurns(existingTurns)
      }
      for (const update of this.projectionBuilder.processBatch([
        { type: "llm:first_token:delivered", payload: data },
      ])) {
        if (update.kind === "upsert") applyTurn(sessionId, update.turn)
      }
    })

    s.on("turn:events", (data: {
      session_id?: string
      events: RawEvent[]
      replayed?: boolean
    }, acknowledge?: () => void) => {
      acknowledgeTurnEvents(acknowledge)
      const sessionId = this._resolveSessionId(data)
      if (!sessionId || !data.events?.length) return
      if (data.events.some((event) =>
        event.type === "compaction:end" ||
        event.type === "compaction:error" ||
        event.type === "compaction:abort"
      )) {
        useChatStore.getState().setCompactionPending(sessionId, false)
      }
      const isReconnectReplay =
        data.replayed === true && this.reconnectingSessions.has(sessionId)
      // 回放到达的 delta 不是"此刻正在生成"，喂进窗口会让速度瞬间虚高。
      //
      // 判据只看 `replayed`，不能复用 isReconnectReplay：服务端**任何**订阅
      // 都会把当前轮的事件缓冲整段重放（bridge.py 调 replay_and_subscribe，
      // 每条都打 `replayed: true`），不只是断线重连。最常见的路径"打开一个正在
      // 生成的会话"就走这条——按重连判定的话，整段历史 token 会被压进一个时间戳，
      // 下一秒采样时分母是"距那次 burst 的毫秒数"，显示出一个虚高的实时值。
      if (data.replayed !== true) {
        recordStreamTokensFromEvents(sessionId, data.events)
      } else {
        // 重放批整批不喂进窗口（整段历史压进一个时间戳会刷出虚高值），其中的
        // `llm:stream:reset` 也不重新处理：它是**断线前就收到过**的事件，当时
        // 已经生效；重放缓冲里 reset 之后还可能有重试成功的 delta，那些 token
        // 断线前已经记进窗口了，再 reset 一次会把有效输出删掉。
        //
        // 但 `loop:turn` 要认：断线期间开始的那一轮只在这里出现它的段号，不更新
        // 的话重连后的真实 delta 与 reset 都会落到被中断的旧段上。
        applyTurnBoundaries(sessionId, data.events)
      }
      markStartedRuns(sessionId, data.events)
      applyWorkflowEvents(sessionId, data.events)
      const terminalChatEndStatus = extractTerminalChatEndStatus(data.events)
      const currentSessionStatus = useSessionStore
        .getState()
        .sessions.find((session) => session.id === sessionId)?.status
      if (
        !terminalChatEndStatus &&
        hasChatRunEvent(data.events) &&
        !useChatStore.getState().isStreaming[sessionId] &&
        currentSessionStatus !== "waiting_for_input"
      ) {
        useSessionStore.getState().updateSessionStatus(sessionId, "running")
        useChatStore.getState().setStreaming(sessionId, true)
        // 新一轮真的开始了：上一轮还没等到的追问建议已经没有意义，撤掉
        // 等待提示，不要让它跟新一轮的生成状态叠在一起显示。
        this._clearAwaitingFollowup(sessionId)
      }
      if (data.events.some((event) => event.type === "session:post_chat_followup")) {
        this._clearAwaitingFollowup(sessionId)
      }
      const existingTurns = useChatStore.getState().turns[sessionId]
      if (existingTurns?.length) {
        this.projectionBuilder._seedTurns(existingTurns)
      }
      const session = useSessionStore
        .getState()
        .sessions.find((candidate) => candidate.id === sessionId)
      const isNativeSession = session?.runtime_type === "native"
      const applyStartedAt = performance.now()
      const updates = this.projectionBuilder.processBatch(data.events)
      const followupCompletesRun = acceptedPostChatFollowupCompletesLatestRun(
        data.events,
        updates,
      )
      for (const update of updates) {
        if (update.kind === "upsert") {
          // Native providers commonly announce loop:turn before the user
          // message and before any provider output. That empty assistant turn
          // is only a projection bootstrap; the message-list fallback already
          // renders one pending assistant turn while the provider is starting.
          // Keeping both creates two "正在生成..." placeholders on the first
          // native request. The real turn is emitted again with its first
          // content/tool/reasoning event, so only suppress this native-only
          // empty bootstrap.
          const turn = update.turn
          if (
            isNativeSession &&
            turn.role === "assistant" &&
            turn.status === "streaming" &&
            turn.blocks.length === 0 &&
            turn.tool_calls.length === 0
          ) {
            continue
          }
          recordLiveTurnRevision(sessionId, update.turn.turn_id)
          useChatStore.getState().upsertTurn(sessionId, update.turn)
          const mode = extractModeFromBlocks(update.turn.blocks)
          if (mode === "planning" || mode === "executing") {
            useSessionStore.getState().setMode(sessionId, mode)
          }
          this._applyProjectionSideEffects(
            sessionId,
            update.turn,
            isReconnectReplay,
            data.replayed === true,
          )
        } else if (update.kind === "workspace_changed") {
          notifyWorkspaceFilesChanged(sessionId, undefined, update.workspacePath)
          if (update.workspacePath) {
            useSessionStore.getState().patchSession(sessionId, {
              workspace_path: update.workspacePath,
            })
            invalidateHomeSidebarSessions()
          }
        }
      }
      this._reportFrontendTelemetry("turn_events_apply", performance.now() - applyStartedAt)
      if (terminalChatEndStatus || followupCompletesRun) {
        const terminalStatus = terminalChatEndStatus ?? "completed"
        useSessionStore
          .getState()
          .updateSessionStatus(sessionId, sessionStatusFromChatEnd(terminalStatus))
        if (terminalStatus === "interrupted") {
          useChatStore.getState().markInterrupted(sessionId)
        } else if (terminalStatus === "failed") {
          useChatStore.getState().markFailed(sessionId)
        }
        useChatStore.getState().setStreaming(sessionId, false)
        this._applyDesiredStreamTokens(sessionId)
        invalidateContextStats(sessionId)
      }
    })

    // 服务端权威队列广播：revision 门控在 store 的 setQueueSnapshot 里，
    // 乱序或重复的旧快照不会顶回新状态。
    s.on("chat:queue:updated", (data?: unknown) => {
      if (!isSessionQueueSnapshot(data)) return
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      useChatStore.getState().setQueueSnapshot(sessionId, data)
    })

    s.on("chat:start", (data?: { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      useChatStore.getState().markBackendRunStarted(sessionId)
      useSessionStore.getState().updateSessionStatus(sessionId, "running")
      useSessionStore.getState().clearErrorMessage(sessionId)
      useChatStore.getState().setStreaming(sessionId, true)
      this._clearAwaitingFollowup(sessionId)
    })

    s.on("chat:end", (data?: {
      status?: string
      session_id?: string
      queued?: boolean
      pause_tool_data?: Record<string, unknown>
      cancelled_client_request_ids?: string[]
      chat_run_id?: string
      replayed?: boolean
    }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        const cancelledRequestIds = Array.isArray(data?.cancelled_client_request_ids)
          ? data.cancelled_client_request_ids.filter(
              (requestId): requestId is string => typeof requestId === "string",
            )
          : []
        if (data?.queued) {
          useChatStore
            .getState()
            .removeOptimisticUserMessages(
              sessionId,
              cancelledRequestIds.length > 0 ? cancelledRequestIds : undefined,
            )
        }
        const pendingRequestId = this.pendingChatRequestIds.get(sessionId)
        const staleQueuedRollback =
          data?.queued === true &&
          cancelledRequestIds.length > 0 &&
          pendingRequestId !== undefined &&
          !cancelledRequestIds.includes(pendingRequestId)
        if (staleQueuedRollback) {
          return
        }
        this.pendingChatRequestIds.delete(sessionId)
        this._flushPendingTurnPatches(sessionId)
        const status = data?.status ?? "completed"
        useSessionStore
          .getState()
          .updateSessionStatus(sessionId, sessionStatusFromChatEnd(status))
        if (status === "interrupted") {
          useChatStore.getState().markInterrupted(sessionId)
        } else if (status === "failed") {
          useChatStore.getState().markFailed(sessionId)
        } else if (status === "completed" && !data?.queued) {
          // 只有正常走完、不是排队态的这一轮才会真的去生成追问建议——
          // 中断/失败/排队态都不会有 session:post_chat_followup 事件，
          // 亮了等待提示也永远等不到清除信号。
          this._armAwaitingFollowup(sessionId)
        }
        useChatStore.getState().setStreaming(sessionId, false)
        this._applyDesiredStreamTokens(sessionId)
        this.recentChatEndAt.set(sessionId, Date.now())
        invalidateContextStats(sessionId)
        if (!data?.queued) {
          const session = useSessionStore
            .getState()
            .sessions.find((candidate) => candidate.id === sessionId)
          if (session?.runtime_type === "native") {
            // Native providers stream provider items directly. Their terminal
            // chat:end is separate from turn:events, so close only this live
            // projection and do not immediately replace it with a history
            // snapshot that may not contain the provider item details.
            const terminalUpdates = this.projectionBuilder.processBatch([
              {
                type: "chat:end",
                payload: {
                  loop_name: "root",
                  status,
                  ...(data?.pause_tool_data
                    ? { pause_tool_data: data.pause_tool_data }
                    : {}),
                },
              },
            ])
            for (const update of terminalUpdates) {
              if (update.kind !== "upsert") continue
              recordLiveTurnRevision(sessionId, update.turn.turn_id)
              useChatStore.getState().upsertTurn(sessionId, update.turn)
              this._applyProjectionSideEffects(sessionId, update.turn)
            }
          } else {
            void this._syncSessionTurnsFromHistory(sessionId)
          }
        }
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "chat:end",
          title:
            status === "paused"
              ? "Waiting for input"
              : status === "interrupted"
              ? "运行已中断"
              : status === "failed"
                ? "Run failed"
                : "Run completed",
          status:
            status === "paused"
              ? "info"
              : status === "interrupted" || status === "failed"
                ? "error"
                : "done",
          detail:
            status === "paused"
              ? "Paused for user input"
              : status === "interrupted"
              ? "用户已中断"
              : status === "failed"
                ? "Streaming failed"
                : "Streaming finished",
        })

        const notifyKind: TaskNotifyKind | null =
          status === "paused"
            ? "waiting_input"
            : status === "failed"
              ? "failed"
              : status === "interrupted"
                ? null
                : "completed"
        if (notifyKind && data?.replayed !== true) {
          notifyTaskEvent({
            sessionId,
            kind: notifyKind,
            dedupeKey: data?.chat_run_id ? `chat:end:${sessionId}:${data.chat_run_id}` : undefined,
          })
        }
      }
    })

    s.on("daemon:capture_frame", (data: CaptureFrameEvent) => {
      this._handleCaptureFrame(data)
    })

    s.on("daemon:capture_stopped", (data: CaptureStoppedEvent) => {
      this._handleCaptureStopped(data)
    })

    s.on("task:updated", (data: { tasks: unknown[]; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useTaskStore.getState().setTasks(sessionId, data.tasks as never[])
      }
    })

    s.on("system:error", (data: { message: string; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        this.pendingChatRequestIds.delete(sessionId)
        this._flushPendingTurnPatches(sessionId)
        const message = isOomText(data.message) ? OOM_MESSAGE : data.message
        useSessionStore.getState().updateSessionStatus(sessionId, "failed")
        useSessionStore.getState().setErrorMessage(sessionId, message)
        useChatStore.getState().markFailed(sessionId)
        useChatStore.getState().setStreaming(sessionId, false)
        this._applyDesiredStreamTokens(sessionId)
        this.recentChatEndAt.set(sessionId, Date.now())
        useRuntimeStore.getState().addEvent(sessionId, {
          type: "system:error",
          title: "Runtime error",
          status: "error",
          detail: message,
        })
      }
    })

    s.on(
      "replay:input_mismatch",
      (data: { session_id?: string; actual_message?: string; expected_message?: string }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        const keepReplay = !window.confirm("即将转入自主模式，是否继续？")
        const message = this.pendingReplayMessages.get(sessionId) ?? data.actual_message ?? ""
        const mode = this.pendingReplayModes.get(sessionId)
        const kbIds = this.pendingReplayKbIds.get(sessionId)
        this.pendingReplayMessages.delete(sessionId)
        this.pendingReplayModes.delete(sessionId)
        this.pendingReplayKbIds.delete(sessionId)
        this.socket.emit(
          "chat:send",
          {
            session_id: sessionId,
            message,
            mode,
            client_request_id: this.pendingChatRequestIds.get(sessionId),
            replay_decision: keepReplay ? "keep_replay" : "continue_replay",
            kb_ids: kbIds,
          },
          (response: { status: string; message?: string | null }) => {
            if (response.status === "accepted") return
            useChatStore.getState().setStreaming(sessionId, false)
            this._applyDesiredStreamTokens(sessionId)
            useChatStore
              .getState()
              .addErrorMessage(sessionId, response.message || "消息未被服务端接受")
          },
        )
      },
    )

    s.on(
      "system:notification",
      (data: {
        session_id?: string
        notification_type?: string
        title?: string
        detail?: string | null
        status?: "info" | "running" | "done" | "error" | string
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        this._applySystemNotification(sessionId, "root", data)
      },
    )

    s.on("task:synced", (data: { tasks: unknown[]; session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        useTaskStore.getState().setTasks(sessionId, data.tasks as never[])
      }
    })

    // 后端编排层直接变更 workspace 文件（例如 whatif rerun rename step 目录）
    // 时发出，不依赖 agent tool 的 turn:patch.workspace_changed 通道。
    s.on("workspace:files_changed", (data: { session_id?: string; file_path?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (sessionId) {
        notifyWorkspaceFilesChanged(sessionId, data.file_path)
      }
    })

    s.on("session:created", (data: { session_id?: string }) => {
      if (!data.session_id) return
      // This user-scoped event may come from another browser or device. REST
      // remains authoritative for list fields and filters.
      refreshSessionLists()
    })

    // 派看板任务会连带建一条会话，而卡片变化事件是这条会话出现的唯一实时信号：
    // 项目会话列表没有轮询，不失效它的话，新派的专业设计任务要刷新一次才会出现在
    // 左侧对话列表里。只在第一次见到某条会话时失效——卡片状态每次变都失效的话，
    // 一个跑着的任务会把整份会话列表反复重拉。
    s.on("agent-board:board-task:changed", (data: AgentBoardBoardTaskChangedEvent) => {
      const projectId = data?.project_id
      const sessionId = data?.task?.session_id
      if (!projectId || !sessionId) return
      const seenKey = `${projectId}:${sessionId}`
      if (seenBoardTaskSessions.has(seenKey)) return
      seenBoardTaskSessions.add(seenKey)
      const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike })
        .__agentQueryClient
      void queryClient
        ?.invalidateQueries({ queryKey: ["agent-board", "sessions", String(projectId)] })
        .catch(() => undefined)
    })

    // ship-attack v2：首次触发 skill 自动绑定后后端广播；前端原地 patch
    // sessions 缓存里的 intent / bound_skill_id，避免成果表改名需要刷新才能看到。
    s.on(
      "session:updated",
      (data: {
        session_id?: string
        intent?: string
        status?: SessionStatus
        model?: string | null
        bound_skill_id?: string | null
        replay_state?: Record<string, unknown> | null
        project_id?: number
        project_name?: string
        chat_group_id?: string | null
        workspace_path?: string
      }) => {
        const sessionId = this._resolveSessionId(data)
        if (!sessionId) return
        const patch: {
          intent?: string
          status?: SessionStatus
          model?: string | null
          bound_skill_id?: string | null
          replay_state?: Record<string, unknown> | null
          chat_group_id?: string | null
        workspace_path?: string
        } = {}
        if ("chat_group_id" in data) patch.chat_group_id = data.chat_group_id
        if (typeof data.intent === "string") patch.intent = data.intent
        if (data.status) patch.status = data.status
        if ("model" in data) patch.model = data.model
        if ("bound_skill_id" in data) patch.bound_skill_id = data.bound_skill_id
        if ("replay_state" in data) patch.replay_state = data.replay_state
        if (typeof data.workspace_path === "string") {
          patch.workspace_path = data.workspace_path
        }
        if (Object.keys(patch).length > 0) {
          useSessionStore.getState().patchSession(sessionId, patch)
        }
        if (
          typeof data.intent === "string" ||
          typeof data.workspace_path === "string"
        ) {
          invalidateHomeSidebarSessions()
        }
        // 同步失效 session detail 缓存：绑定后 primary_skill_snapshot 从 null
        // 变为 skill 快照，useSessionSkillMeta 需重新拉取才能让中间栏阶段徽章
        // 和并行控件出现（见 PR #564 codex review P1）。
        invalidateSessionDetail(sessionId)
      },
    )

    s.on("session:rewind", (data: { checkpoint_id: string }) => {
      if (!this.subscribedSession) return
      const sessionId = this.subscribedSession
      // Clear mode and error so history reload can re-infer them
      const { modes, ...rest } = useSessionStore.getState()
      const { [sessionId]: _, ...restModes } = modes
      useSessionStore.setState({ ...rest, modes: restModes })
      useSessionStore.getState().clearErrorMessage(sessionId)
      // 历史已被改写：作废在途的旧加载并重新拉一次
      useSessionStore.getState().reloadSessionHistory(sessionId)
      useRuntimeStore.getState().addEvent(sessionId, {
        type: "session:rewind",
        title: "Conversation rewound",
        status: "info",
        detail: data.checkpoint_id,
      })
      invalidateSessionCheckpoints(sessionId)
    })

    const handleArtifact = (sessionId: string, data: ArtifactEvent) => {
      if (_isHiddenPath(data.file_path)) return

      // 只处理当前订阅的 session，避免 attachSession 附加的其他 session 的文件推到预览面板
      if (sessionId !== this.subscribedSession) return

      const relPath = toSessionRelativeFilePath(sessionId, data.file_path)
      const type = resolveArtifactType(data.content_type)
      const filePath = `/api/sessions/${sessionId}/files/${encodeURIComponent(relPath)}`
      const fileUrl = this.client.buildAuthedUrl(filePath)
      const content =
        type === "ppt"
          ? filePath
          : type === "image" || type === "pdf" || type === "docx" || type === "excel"
          ? fileUrl
          : data.content

      revealWorkspaceArtifact(
        {
          type,
          content,
          sourceUrl: type === "ppt" ? fileUrl : undefined,
          title: data.title,
          key: relPath,
          servePath: type === "html" ? relPath : undefined,
          revision: Date.now(),
        },
        relPath,
      )
    }

    s.on("artifact:created", (data: ArtifactEvent) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      notifyWorkspaceFilesChanged(sessionId, data.file_path)
      handleArtifact(sessionId, data)
    })
    s.on("bg:started", (data: BackgroundTaskEvent & { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      invalidateBackgroundTasks(sessionId)
    })
    s.on("bg:tasks_completed", (data: BackgroundCompletedEvent) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      // Refetch rather than patching a local copy. The server is the only
      // source of truth, so there is no event ordering to reconcile, and the
      // real status (cancelled / lost / failed) arrives unmodified instead of
      // being flattened into "done".
      invalidateBackgroundTasks(sessionId)
    })
    s.on("skills:changed", (data?: { session_id?: string }) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      invalidateSkillStats(sessionId)
      invalidateSessionSkills(sessionId)
    })
    s.on("artifact:updated", (data: ArtifactEvent) => {
      const sessionId = this._resolveSessionId(data)
      if (!sessionId) return
      notifyWorkspaceFilesChanged(sessionId, data.file_path)
      if (sessionId !== this.subscribedSession) return
      if (data.old_string != null && data.new_string != null) {
        const relPath = toSessionRelativeFilePath(sessionId, data.file_path)
        revealWorkspaceArtifact(
          {
            type: "diff",
            content: data.new_string,
            oldContent: data.old_string,
            title: data.title,
            key: relPath,
          },
          relPath,
        )
        return
      }
      handleArtifact(sessionId, data)
    })
  }

  private _bindConnectionHandlers() {
    this.socket.on("connect", () => {
      this.authBusyReconnect.cancel()
      useConnectionStore.getState().markConnected()
      console.log("[agent-socket] connected, id:", this.socket.id)
      this.joinedSessions.clear()
      this.requestedJoins.clear()
      this.pendingJoins.clear()
      // 首页侧栏通过 React Query 分页读取会话；避免连接时再发起一次全量
      // listSessions 请求。非首页仍需刷新 Zustand store，供其它页面使用。
      refreshSessionLists(!isHomeSessionListRoute())
      const sessionId = this.subscribedSession
      if (sessionId) {
        useSessionStore.getState().setActiveSession(sessionId)
        // 重连后 socket.io 会分配新 sid，旧 sid 在后端 room 里的订阅关系不
        // 会迁移过来 —— 必须重新 emit session:subscribe，否则后端 room
        // 广播的 turn:patch / chat:end 我们收不到，UI 会卡在 "运行中 + 停
        // 止按钮"（因为没机会把 isStreaming 翻回 false）。
        void this._ensureJoined(sessionId)
        // 断线期间的排队/暂停广播收不到，重连后补一份权威队列快照。
        void this.queueSnapshot(sessionId)
      }
      const batchItems = [...this.attachedSessions]
        .filter((id) => id !== sessionId)
        .map((id) => ({ session_id: id, mode: "status" as const }))
      if (batchItems.length > 0) {
        this.socket.emit("session:subscribe_batch", { sessions: batchItems })
      }
      // 协同空间同理：重连后新 sid 不在任何 ``chat-room:<id>`` 里。
      // 不能靠 refCount 从 0 变 1 触发——房间页一直挂着，计数始终非零，
      // 不补订阅的话断线重连后就再也收不到房间事件（除非导航或刷新）。
      // 服务和 session 一样用 emit 重订阅，让服务端把新 sid 放进 room。
      for (const projectId of this.boardProjectRefCounts.keys()) {
        this.socket.emit("agent-board:project:subscribe", { project_id: projectId },
          (response: { ok?: boolean }) => {
            if (!response?.ok) return
            // 入房间后补取断线期间的变更，后续更新由房间事件继续同步。
            const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
            void queryClient?.invalidateQueries({ queryKey: ["agent-board", "project", String(projectId)] })
            void queryClient?.invalidateQueries({ queryKey: ["agent-board", "projects"] })
          },
        )
      }
      for (const roomId of this.chatRoomRefCounts.keys()) {
        this.socket.emit("room:subscribe", { room_id: roomId })
      }
    })

    this.socket.on("connect_error", (err: Error) => {
      useConnectionStore.getState().markDisconnected()
      if (this.authBusyReconnect.schedule(err, () => {
        if (this.socket.connected || this.socket.active || !hasAuthenticatedSession(this.client)) {
          return
        }
        this._requestConnect()
      })) {
        console.warn("[agent-socket] authentication busy, retry scheduled")
        return
      }
      this.authBusyReconnect.cancel()
      console.error("[agent-socket] connect_error:", err.message)
    })

    this.socket.on("disconnect", (reason: string) => {
      this.authBusyReconnect.cancel()
      if (this.subscribedSession) {
        this.reconnectingSessions.add(this.subscribedSession)
      }
      // 旧 sid 的 room 持有已经失效；立即清掉可让显式重试与自动 connect
      // 走同一条重新订阅路径，也避免把旧 join 误当成仍然有效。
      this.joinedSessions.clear()
      this.requestedJoins.clear()
      this.pendingJoins.clear()
      useConnectionStore.getState().markDisconnected()
      console.log("[agent-socket] disconnected:", reason)
    })

    this.socket.io.on("reconnect_attempt", (attempt: number) => {
      useConnectionStore
        .getState()
        .markConnecting(typeof attempt === "number" ? attempt : 0)
    })
  }

  private _applyProjectionSideEffects(
    sessionId: string,
    turn: TurnProjection,
    suppressPlanReveal = false,
    isReplay = false,
  ) {
    for (const block of turn.blocks) {
      if (block.type === "tool_result" && isOomResult(block.content)) {
        this._notifySandboxOom(sessionId, block.tool_call_id ?? turn.id)
      }

      if (block.type === "tool_bridge" && isToolBridgeContent(block.content)) {
        if (block.content.action === "gis.goals.updated" && isGisGoalListPayload(block.content.payload)) {
          useGisStore.getState().setGoals(sessionId, block.content.payload.goals as never[])
          continue
        }

        if (
          block.content.action === "gis.resources.updated" &&
          isGisResourceListPayload(block.content.payload)
        ) {
          useGisStore
            .getState()
            .setResources(sessionId, block.content.payload.resources as never[])
          continue
        }

        if (
          block.content.action === "gis.targets.updated" &&
          isGisTargetListPayload(block.content.payload)
        ) {
          useGisStore.getState().setTargets(sessionId, block.content.payload.targets as never[])
          continue
        }

        if (block.content.action.startsWith("map.")) {
          useGisStore.getState().pushMapCommand(sessionId, {
            action: block.content.action,
            payload: block.content.payload,
            toolCallId: block.tool_call_id,
          })
          continue
        }

        if (block.content.action.startsWith("solution.creator.")) {
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("blade:solution-creator-bridge", {
                detail: {
                  sessionId,
                  action: block.content.action,
                  payload: block.content.payload,
                },
              }),
            )
          }
          continue
        }

        const deliveryKey = buildToolBridgeDeliveryKey(sessionId, turn, block)
        if (this.deliveredBridgeKeys.has(deliveryKey)) {
          continue
        }
        this.deliveredBridgeKeys.add(deliveryKey)

        const envelope = {
          __bladeBridge: true,
          direction: "agent-to-host",
          action: block.content.action,
          payload: block.content.payload,
          meta: {
            sessionId,
            ...(block.tool_call_id ? { toolCallId: block.tool_call_id } : {}),
            timestamp: Date.now(),
          },
        } as const
        dispatchBladeBridge(envelope)
        postToParent(envelope)
        continue
      }

      if (block.type !== "tool_ui" || !block.tool_call_id || !isUiMeta(block.content)) {
        continue
      }
      const ui = block.content
      if (ui.target !== "preview") {
        continue
      }
      const resolved = resolveToolUiCardContent(ui)
      if (!resolved) {
        continue
      }
      const previewType: PreviewTarget["type"] = resolved.type
      const previewContent = resolved.content
      const previewKey = buildToolUiCardKey(block.tool_call_id, resolved.type, resolved.content)
      const signature = buildToolPreviewSignature(previewContent, previewType)
      if (this.previewArtifactsByToolCall.get(previewKey) === signature) {
        continue
      }
      this.previewArtifactsByToolCall.set(previewKey, signature)
      const appDevSession = useSessionStore
        .getState()
        .sessions.find((session) => session.id === sessionId && session.solution_id === "app-dev")
      if (isAppDevApplicationPreview(ui, Boolean(appDevSession))) {
        const uiStore = useUiStore.getState()
        if (uiStore.rightPanelAutoJump) {
          uiStore.clearRightPanelTabUnread("vibe-preview")
          uiStore.setActiveRightTab("vibe-preview")
          if (uiStore.rightPanelCollapsed) uiStore.setRightPanelCollapsed(false)
        } else {
          uiStore.markRightPanelTabUnread("vibe-preview")
        }
        invalidateAppDevPreview(sessionId)
        continue
      }
      useUiStore.getState().pushArtifact(
        {
          type: previewType,
          content: previewContent,
          title: ui.title ?? "工具预览",
          key: previewKey,
          bridgeSessionId: sessionId,
        },
        "system",
      )
    }

    for (const [blockIndex, block] of turn.blocks.entries()) {
      if (block.type !== "system_notification" || !isRecord(block.content)) {
        continue
      }
      this._applySystemNotification(sessionId, turn.loop_id, block.content as SystemNotification, {
        isReplay,
        dedupeKey: `${sessionId}:${turn.id}:${blockIndex}`,
      })
    }

    for (const toolCall of turn.tool_calls) {
      const planDeliveryKey = `${sessionId}:${toolCall.id}`
      if (
        (turn.loop_id || "root") === "root" &&
        toolCall.status === "done" &&
        !this.finishedPlanToolCalls.has(planDeliveryKey) &&
        isPlanUpdateTool({ name: toolCall.tool_name }) &&
        parsePlanUpdate(toolCall.arguments)
      ) {
        this.finishedPlanToolCalls.add(planDeliveryKey)
        if (!suppressPlanReveal) {
          useChatStore.getState().markPlanUpdatedLive(sessionId)
        }
      }
      if (toolCall.status === "done" || toolCall.status === "error") {
        if (isOomResult(toolCall.result)) {
          this._notifySandboxOom(sessionId, toolCall.id)
        }
        this._maybeOpenCaptureArtifact(sessionId, toolCall.result)
      }
      this._maybeRevealBrowserPanel(toolCall)
      this._maybeRevealComputerMirrorPanel(toolCall, sessionId)
    }
  }

  private _handleCaptureFrame(data: CaptureFrameEvent) {
    const sessionId = this._resolveSessionId(data)
    const streamId = typeof data.stream_id === "string" ? data.stream_id : ""
    if (!sessionId || !streamId || sessionId !== this.subscribedSession) return
    captureFrameCache.set(streamId, data)
    const title = `运行窗口捕获 ${streamId.slice(-6)}`
    useUiStore.getState().upsertArtifact(
      {
        type: "capture",
        content: streamId,
        title,
        key: `capture:${streamId}`,
        revision: typeof data.seq === "number" ? data.seq : Date.now(),
      },
      { reveal: false, activate: false },
    )
  }

  private _handleCaptureStopped(data: CaptureStoppedEvent) {
    const streamId = typeof data.stream_id === "string" ? data.stream_id : ""
    if (!streamId) return
    captureFrameCache.delete(streamId)
  }

  private _maybeOpenCaptureArtifact(sessionId: string, result: unknown) {
    const payload = parseCaptureResult(result)
    if (!payload?.stream_id) return
    const streamId = payload.stream_id
    useUiStore.getState().pushArtifact(
      {
        type: "capture",
        content: streamId,
        title: payload.title ?? `运行窗口捕获 ${streamId.slice(-6)}`,
        key: `capture:${streamId}`,
        revision: Date.now(),
        bridgeSessionId: sessionId,
      },
      "system",
    )
  }

  /** agent 一旦在沙盒里跑 `chrome ...`（操作内置浏览器）就自动把右侧面板切到
   *  「浏览器」标签，让用户围观。与文件预览共用 rightTabActivationId → 谁最后发生
   *  谁占据面板，不再是文件单向碾压。用户手动切走别的标签会关掉 rightPanelAutoJump
   *  （见 RightPanel.setTab），此后浏览器活动只标未读、不再抢占。
   *
   *  `chrome shutdown` 排除在外，不触发跳转也不标未读：这条命令的意图是关闭
   *  浏览器省资源，把面板重新拽出来、重新连上镜像流（viewers 从 0 变回 >0）
   *  跟这个意图直接矛盾，会让"关闭"实际不生效。
   *
   *  去重标记必须放在 shutdown 判断之后：工具调用参数是流式到达的，前半段
   *  单看可能刚好是一条完整的纯 `chrome shutdown`（比如后面还要接
   *  `&& chrome new ...` 但还没流到），如果这时候就标了去重，等参数继续流到
   *  变成复合命令、不再是纯 shutdown 时，后续每次调用都会被最上面那行 dedupe
   *  提前拦掉，永远评估不到最新的参数——历史记录一次性加载完整参数、不会有
   *  这个"中途只看到一半"的问题，于是流式和历史对同一条最终命令算出不同结果，
   *  违反"流式与历史必须产生相同结果"这条不变量。只有真的要展开面板时才标
   *  去重，命中 shutdown 分支时不标，让后续参数增量继续重新判断。 */
  private _maybeRevealBrowserPanel(toolCall: { id: string; arguments?: string }) {
    if (this.browserRevealedToolCalls.has(toolCall.id)) return
    if (!isAgentBrowserToolCall(toolCall.arguments)) return
    if (isAgentBrowserShutdownToolCall(toolCall.arguments)) return
    this.browserRevealedToolCalls.add(toolCall.id)
    const uiStore = useUiStore.getState()
    if (uiStore.rightPanelAutoJump) {
      uiStore.clearRightPanelTabUnread("browser")
      uiStore.setActiveRightTab("browser")
      // agent 开始操作浏览器时，若右侧面板是收起的，自动展开，让用户直接看到镜像
      // （否则自动跳转到「浏览器」标签但面板收着，等于没跳）。
      if (uiStore.rightPanelCollapsed) uiStore.setRightPanelCollapsed(false)
    } else {
      uiStore.markRightPanelTabUnread("browser")
    }
  }

  /** 同 _maybeRevealBrowserPanel，只是判据换成 `computer launch`（启动通用应用
   *  镜像）、目标标签换成「app-mirror」。两者并列、互不影响——一次对话里agent
   *  可能既操作过浏览器又启动过应用镜像，谁最后发生谁占据面板。
   *
   *  用户已经把「电脑镜像」拿到独立窗口里看着时（AppMirrorViewer 的「新窗口
   *  打开」按钮，见 popup-registry.ts）跳过：独立窗口和面板标签是两块完全
   *  独立的画面，不该因为 agent 又调用了一次镜像工具就把用户当前正看着的
   *  面板标签拽走。
   *
   *  只认参数命中 `computer launch` 还不够——必须等这条 Bash 调用真的跑完并
   *  确认成功才展示/跳转（Codex review 指出）：可执行文件缺失、不可执行、
   *  启动后随即退出这些 appmirrord 侧的失败，命中参数的那一刻还判断不出来，
   *  过早展示会把用户带到一个连不上任何画面的空面板。还没跑完（pending）时
   *  不下结论，也不写进 computerMirrorRevealedToolCalls 去重集合——等下一次
   *  状态更新（同一个 toolCall.id）再重新判断；跑完之后不管成功失败都只判
   *  一次，失败就不展示、不再重试（同一个 tool_call 不会再变回 pending）。 */
  private _maybeRevealComputerMirrorPanel(
    toolCall: { id: string; arguments?: string; status?: string; result?: unknown },
    sessionId: string,
  ) {
    if (this.computerMirrorRevealedToolCalls.has(toolCall.id)) return
    if (!isAgentComputerToolCall(toolCall.arguments)) return
    const outcome = classifyAgentComputerLaunchOutcome(toolCall)
    if (outcome === "pending") return
    this.computerMirrorRevealedToolCalls.add(toolCall.id)
    // "unknown"（result 缺失，见 classifyAgentComputerLaunchOutcome 头注释）
    // 正常不会出现在实时流里——这条 tool_call 是刚跑完、还没被压缩过的，
    // result 应该是完整的；真出现了大概率是别的异常。跟 RightPanel.tsx 的
    // 历史标签页展示不同，这里决定的是"要不要自动把用户跳过去"，证据不足时
    // 保守起见不跳转，不能反过来按"succeeded"处理。
    if (outcome === "failed" || outcome === "unknown") return
    if (isAppMirrorPopupOpen(sessionId)) return
    const uiStore = useUiStore.getState()
    if (uiStore.rightPanelAutoJump) {
      uiStore.clearRightPanelTabUnread("app-mirror")
      uiStore.setActiveRightTab("app-mirror")
      if (uiStore.rightPanelCollapsed) uiStore.setRightPanelCollapsed(false)
    } else {
      uiStore.markRightPanelTabUnread("app-mirror")
    }
  }

  private _notifySandboxOom(sessionId: string, key: string) {
    const dedupeKey = `${sessionId}:${key}`
    if (this.oomNotifiedKeys.has(dedupeKey)) return
    this.oomNotifiedKeys.add(dedupeKey)
    useChatStore.getState().addErrorMessage(sessionId, OOM_MESSAGE)
    useRuntimeStore.getState().addEvent(sessionId, {
      type: "sandbox:oom",
      title: "沙盒内存超限",
      status: "error",
      detail: OOM_MESSAGE,
    })
  }

  private async _syncSessionTurnsFromHistory(sessionId: string) {
    try {
      // 用本 AgentSocket 持有的 client（不依赖全局 bootstrap client）。请求在 store 真的取数时
      // 才发：取哪种窗口由 store 决定（权威刷新按当前窗口首条），提前发就白发了——而且没人
      // await，失败还会变成 unhandled rejection。
      await useSessionStore.getState().refreshSessionHistory(sessionId, async ({ fromEntryId }) => ({
        page: await this.client.sessions.getSessionTurnsPage(
          sessionId,
          fromEntryId ? { fromEntryId } : undefined,
        ),
        tasks: null,
      }))
    } catch {
      // Best-effort history repair for missed early realtime events.
    }
  }

  private _seedFinishedPlanToolCalls(sessionId: string, turns: TurnProjection[]) {
    for (const turn of turns) {
      for (const toolCall of turn.tool_calls) {
        if (
          (turn.loop_id || "root") === "root" &&
          toolCall.status === "done" &&
          isPlanUpdateTool({ name: toolCall.tool_name }) &&
          parsePlanUpdate(toolCall.arguments)
        ) {
          this.finishedPlanToolCalls.add(`${sessionId}:${toolCall.id}`)
        }
      }
    }
  }

  private async _syncIdleSessionStatus(sessionId: string) {
    try {
      const session = await this.client.sessions.getSession(sessionId)
      if (useChatStore.getState().isStreaming[sessionId]) return
      useSessionStore.getState().patchSession(sessionId, {
        status: session.status,
        updated_at: session.updated_at,
      })
    } catch {
      // Best-effort status repair for sessions that finished while disconnected.
    }
  }

  private _applySystemNotification(
    sessionId: string,
    loopId: string,
    notification: SystemNotification,
    options?: { isReplay?: boolean; dedupeKey?: string },
  ) {
    const notificationType = notification.notification_type ?? "system_notification"
    const title = notification.title ?? notificationType
    const detail =
      typeof notification.detail === "string"
        ? notification.detail
        : notification.detail == null
          ? undefined
          : JSON.stringify(notification.detail)
    const status =
      notification.status === "running" ||
      notification.status === "done" ||
      notification.status === "error"
        ? notification.status
        : "info"

    useRuntimeStore.getState().addEvent(sessionId, {
      type: notificationType,
      title,
      status,
      detail,
      loopName: loopId,
    })

    if (
      !options?.isReplay &&
      (status === "done" || status === "error") &&
      isTaskEndNotificationType(notificationType, isRecord(notification.metadata) ? notification.metadata.run_status : undefined)
    ) {
      notifyTaskEvent({
        sessionId,
        kind: status === "error" ? "failed" : "completed",
        title,
        detail,
        dedupeKey: options?.dedupeKey,
      })
    }

    if (notificationType !== "bg:started" || !isRecord(notification.metadata)) {
      return
    }

    const taskId = typeof notification.metadata.task_id === "string" ? notification.metadata.task_id : ""
    if (!taskId) return

    invalidateBackgroundTasks(sessionId)
  }

  subscribe(sessionId: string) {
    const previousSessionId = this.subscribedSession
    const isSameSession = previousSessionId === sessionId
    this.subscribedSession = sessionId
    if (previousSessionId && !isSameSession) {
      useUiBridgeStore.getState().clearSession(previousSessionId)
      // Switching to status mode drops the full session room. Forget
      // the local join state too, so returning to the session performs a full
      // subscribe instead of mistaking a status-only refresh for a rejoin.
      this.requestedJoins.delete(previousSessionId)
      this.joinedSessions.delete(previousSessionId)
      this.pendingJoins.delete(previousSessionId)
      this.pendingInitialBaselines.delete(previousSessionId)
      this.reconnectingSessions.delete(previousSessionId)
      // 队列快照是会话级状态：切走即丢弃，切回来再取权威快照。
      useChatStore.getState().clearQueue(previousSessionId)
      // Foreground completion does not mean background work has ended.
      // Keep only lightweight status events for every previously opened session.
      this.attachSession(previousSessionId)
    }
    if (!isSameSession) {
      // 延迟切换只保护当前回复；换会话后新订阅应直接使用用户最新选择。
      this.streamTokens = this.desiredStreamTokens
    }
    if (!isSameSession) {
      // Clear artifacts and card states from previous session
      this.previewArtifactsByToolCall.clear()
      this.deliveredBridgeKeys.clear()
      useUiStore.getState().clearArtifacts()
      useCardStateStore.getState().clearAllStates()
      this.projectionBuilder.reset()
      this.reconnectingSessions.delete(sessionId)
    }
    // 队列是服务端权威状态：订阅后主动取一份快照，不等广播。
    void this.queueSnapshot(sessionId)
    if (this.joinedSessions.get(sessionId) === this.streamTokens) {
      void this.refreshRunningState(sessionId).catch(() => undefined)
      return
    }
    if (this.reconnectingSessions.has(sessionId)) {
      void this._ensureJoined(sessionId)
      return
    }
    void this._ensureInitialJoined(sessionId)
  }

  /** 首次 full 订阅前先取得权威历史并建立计划基线。重连不走这里，而是先
   *  重新入房间再补数，避免制造新的断线窗口。 */
  private _ensureInitialJoined(sessionId: string): Promise<void> {
    const pending = this.pendingInitialBaselines.get(sessionId)
    if (pending) return pending

    const prepare = async () => {
      const sessionState = useSessionStore.getState()
      let existingTurns = useChatStore.getState().turns[sessionId]
      if (!existingTurns?.length && !sessionState.isFreshSession(sessionId)) {
        await this._syncSessionTurnsFromHistory(sessionId)
        existingTurns = useChatStore.getState().turns[sessionId]
      }
      if (this.subscribedSession !== sessionId) return
      if (existingTurns?.length) this._seedFinishedPlanToolCalls(sessionId, existingTurns)
      await this._ensureJoined(sessionId)
    }
    const initialJoin = prepare().finally(() => {
      this.pendingInitialBaselines.delete(sessionId)
    })
    this.pendingInitialBaselines.set(sessionId, initialJoin)
    return initialJoin
  }

  subscribeAgentBoardProject(projectId: string | number) {
    this._ensureConnected()
    const id = Number(projectId)
    const prev = this.boardProjectRefCounts.get(id) ?? 0
    this.boardProjectRefCounts.set(id, prev + 1)
    if (prev === 0) {
      this.socket.emit("agent-board:project:subscribe", { project_id: id })
    }
  }

  unsubscribeAgentBoardProject(projectId: string | number) {
    const id = Number(projectId)
    const prev = this.boardProjectRefCounts.get(id) ?? 0
    if (prev <= 1) {
      this.boardProjectRefCounts.delete(id)
      this.socket.emit("agent-board:project:unsubscribe", { project_id: id })
    } else {
      this.boardProjectRefCounts.set(id, prev - 1)
    }
  }

  /**
   * 订阅一个群聊房间的实时广播。
   *
   * 和看板项目一样做引用计数：同一个房间可能被列表和房间视图同时订阅，先退出的
   * 那个不该把另一个的广播一起掐掉。
   */
  subscribeChatRoom(roomId: string) {
    this._ensureConnected()
    const prev = this.chatRoomRefCounts.get(roomId) ?? 0
    this.chatRoomRefCounts.set(roomId, prev + 1)
    if (prev === 0) {
      this.socket.emit("room:subscribe", { room_id: roomId })
    }
  }

  unsubscribeChatRoom(roomId: string) {
    const prev = this.chatRoomRefCounts.get(roomId) ?? 0
    if (prev <= 1) {
      this.chatRoomRefCounts.delete(roomId)
      this.socket.emit("room:unsubscribe", { room_id: roomId })
    } else {
      this.chatRoomRefCounts.set(roomId, prev - 1)
    }
  }

  onChatRoomMessage(handler: (data: { room_id?: string }) => void) {
    this.socket.on("room:message", handler)
    return () => {
      this.socket.off("room:message", handler)
    }
  }

  onChatRoomStage(
    handler: (data: { room_id?: string; stage?: unknown }) => void,
  ) {
    this.socket.on("room:stage", handler)
    return () => {
      this.socket.off("room:stage", handler)
    }
  }

  onChatRoomMembersChanged(handler: (data: { room_id?: string }) => void) {
    this.socket.on("room:members_changed", handler)
    return () => {
      this.socket.off("room:members_changed", handler)
    }
  }

  /** 自己被移出协同空间。服务端同时会把我们的 sid 踢出实时房间。 */
  onChatRoomEvicted(handler: (data: { room_id?: string }) => void) {
    this.socket.on("room:evicted", handler)
    return () => {
      this.socket.off("room:evicted", handler)
    }
  }

  onAgentBoardTaskChanged(handler: (data: AgentBoardBoardTaskChangedEvent) => void) {
    this.socket.on("agent-board:board-task:changed", handler)
    return () => {
      this.socket.off("agent-board:board-task:changed", handler)
    }
  }

  onAgentBoardFileOp(handler: (data: AgentBoardFileOpEvent) => void) {
    this.socket.on("agent-board:file-op", handler)
    return () => {
      this.socket.off("agent-board:file-op", handler)
    }
  }

  /**
   * 订阅 session:updated（智能体意图、状态等会话属性变更）。全局 handler 只会
   * patch 已在 useSessionStore 列表里的会话；看板任务这类不在列表里的
   * 会话，由调用方通过本方法自行消费属性更新。
   */
  onSessionUpdated(
    handler: (data: {
      session_id?: string
      intent?: string
      status?: string
      project_id?: number
      project_name?: string
      workspace_path?: string
    }) => void,
  ) {
    this.socket.on("session:updated", handler)
    return () => {
      this.socket.off("session:updated", handler)
    }
  }

  unsubscribe() {
    const previousSessionId = this.subscribedSession
    if (previousSessionId) {
      useUiBridgeStore.getState().clearSession(previousSessionId)
      this.subscribedSession = null
      this.attachSession(previousSessionId)
      this.requestedJoins.delete(previousSessionId)
      this.joinedSessions.delete(previousSessionId)
      this.pendingJoins.delete(previousSessionId)
      this.pendingInitialBaselines.delete(previousSessionId)
      this.reconnectingSessions.delete(previousSessionId)
      useChatStore.getState().clearQueue(previousSessionId)
    }
    this.streamTokens = this.desiredStreamTokens
    this.previewArtifactsByToolCall.clear()
    this.deliveredBridgeKeys.clear()
  }

  /**
   * 附加订阅：仅把当前 sid 加进 sessionId 的 room，不切 subscribedSession，
   * 也不清空当前会话的 artifact/card state。用于"并行拟制"这类场景 ——
   * 创建 N 个后台 session 后需要收到它们的 chat:end / task:updated 才能让
   * 成果表里那几条卡片状态流转到"已完成"；缺失订阅时广播事件永远到不了
   * 前端，卡片就会停留在乐观写入的"运行中"态。
   *
   * 状态订阅由服务端一次完成模式切换；当前可见会话保留完整订阅。
   * 同时把 sessionId 记到 attachedSessions，连接断开重连时一并重新订阅，
   * 避免长会话期间断网后再回来时丢掉该 session 的 turn 事件。
   */
  attachSession(sessionId: string) {
    this.attachedSessions.add(sessionId)
    // Other panels may attach the visible session; retain its full stream.
    if (sessionId !== this.subscribedSession) void this._ensureJoined(sessionId, "status")
  }

  private _ensureJoined(sessionId: string, mode: "full" | "status" = "full"): Promise<void> {
    // status 订阅不记录到 joinedSessions，直接 fire-and-forget
    if (mode === "status") {
      this.socket.emit("session:subscribe", { session_id: sessionId, mode: "status" })
      return Promise.resolve()
    }

    if (this.joinedSessions.get(sessionId) === this.streamTokens) {
      return Promise.resolve()
    }

    this.requestedJoins.add(sessionId)
    const pending = this.pendingJoins.get(sessionId)
    if (pending) {
      return pending
    }

    const requestedStreamTokens = this.streamTokens
    const join = new Promise<void>((resolve, reject) => {
      this.socket.timeout(5_000).emit(
        "session:subscribe",
        {
          session_id: sessionId,
          event_format: "raw",
          internal_stream_tokens: requestedStreamTokens,
        },
        (err: Error | null, response?: { ok?: boolean; message?: string; is_running?: boolean }) => {
          if (err) {
            reject(err)
            return
          }
          if (response && response.ok === false) {
            reject(new Error(response.message || "Session subscription failed"))
            return
          }
          this.reconnectingSessions.delete(sessionId)
          if (this.requestedJoins.has(sessionId)) {
            this.joinedSessions.set(sessionId, requestedStreamTokens)
          }
          if (response?.is_running) {
            useSessionStore.getState().updateSessionStatus(sessionId, "running")
            useChatStore.getState().setStreaming(sessionId, true)
          } else {
            if (useChatStore.getState().isStreaming[sessionId]) {
              useChatStore.getState().setStreaming(sessionId, false)
            }
            // 完整订阅成功也代表重连恢复完成。空闲时必须重新加载持久化投影：
            // AskUserQuestion 暂停态在断线前 isStreaming 已经是 false，但内存里的
            // 工具/会话状态仍可能过期，不能以 isStreaming 作为是否补数的条件。
            void this._syncSessionTurnsFromHistory(sessionId)
            void this._syncIdleSessionStatus(sessionId)
          }
          resolve()
        },
      )
    }).finally(() => {
      this.pendingJoins.delete(sessionId)
    })

    this.pendingJoins.set(sessionId, join)
    return join
  }

  refreshRunningState(sessionId: string): Promise<boolean> {
    this._ensureConnected()
    return new Promise((resolve, reject) => {
      this.socket.timeout(5_000).emit(
        "session:subscribe",
        sessionId === this.subscribedSession
          ? { session_id: sessionId, event_format: "raw", internal_stream_tokens: this.streamTokens }
          : { session_id: sessionId, mode: "status" },
        (
          err: Error | null,
          response?: { ok?: boolean; message?: string; is_running?: boolean },
        ) => {
          if (err) {
            reject(err)
            return
          }
          if (!response || response.ok === false || typeof response.is_running !== "boolean") {
            reject(new Error(response?.message || "Session running state unavailable"))
            return
          }
          if (response.is_running) {
            useSessionStore.getState().updateSessionStatus(sessionId, "running")
            useChatStore.getState().setStreaming(sessionId, true)
          } else {
            if (useChatStore.getState().isStreaming[sessionId]) {
              useChatStore.getState().setStreaming(sessionId, false)
            }
            void this._syncSessionTurnsFromHistory(sessionId)
            void this._syncIdleSessionStatus(sessionId)
          }
          resolve(response.is_running)
        },
      )
    })
  }

  setStreamTokens(streamTokens: boolean) {
    if (this.desiredStreamTokens === streamTokens) return
    this.desiredStreamTokens = streamTokens
    // setBaseUrl 会为同一个 client 重建 AgentSocket；内部偏好不进入公共 SDK options。
    internalStreamTokenPreferences.set(this.client, streamTokens)
    const sessionId = this.subscribedSession
    if (!sessionId) {
      this.streamTokens = streamTokens
      return
    }
    if (useChatStore.getState().isStreaming[sessionId]) return
    this._applyDesiredStreamTokens(sessionId)
  }

  private _applyDesiredStreamTokens(sessionId: string) {
    if (this.streamTokens === this.desiredStreamTokens) return
    this.streamTokens = this.desiredStreamTokens
    const pending = this.pendingJoins.get(sessionId)
    void (pending ?? Promise.resolve()).catch(() => undefined).then(() => {
      if (this.subscribedSession !== sessionId) return
      void this._ensureJoined(sessionId)
    })
  }

  /** 主回复正常结束、且不是排队态：追问建议大概率会来，先亮出"正在生成"
   * 提示，超时兜底见字段注释。 */
  private _armAwaitingFollowup(sessionId: string) {
    // 回放会话按录制内容重放历史，`run_replay_turn` 也会发一次
    // `status: "completed"` 的 chat:end，但不会真的另起一次追问建议的
    // LLM 调用——不排掉的话每重放完一轮都会亮起"正在生成追问建议…"，
    // 而且永远等不到 session:post_chat_followup 去清除它，一直挂到
    // 30 秒兜底超时，重放几轮就重复出现一次。
    const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId)
    if (toReplaySnapshot(session?.replay_state)?.isReplay) return
    this.awaitingFollowupTimeouts.get(sessionId) && clearTimeout(this.awaitingFollowupTimeouts.get(sessionId))
    useChatStore.getState().setAwaitingFollowup(sessionId, true)
    const timeout = setTimeout(() => {
      this.awaitingFollowupTimeouts.delete(sessionId)
      useChatStore.getState().setAwaitingFollowup(sessionId, false)
    }, 30_000)
    this.awaitingFollowupTimeouts.set(sessionId, timeout)
  }

  private _clearAwaitingFollowup(sessionId: string) {
    const timeout = this.awaitingFollowupTimeouts.get(sessionId)
    if (timeout) {
      clearTimeout(timeout)
      this.awaitingFollowupTimeouts.delete(sessionId)
    }
    useChatStore.getState().setAwaitingFollowup(sessionId, false)
  }

  private _shouldWaitForJoinBeforeSend(sessionId: string): boolean {
    return (
      this.subscribedSession === sessionId ||
      this.joinedSessions.has(sessionId) ||
      this.pendingJoins.has(sessionId) ||
      this.requestedJoins.has(sessionId)
    )
  }

  async send(
    sessionId: string,
    message: MessageContent,
    mode?: string,
    askuserAnswer?: Record<string, unknown>,
    extras?: {
      model?: string
      thinkingOverride?: boolean
      reasoningLevel?: string
      whatif?: {
        from_step: number
        quotes: Array<Record<string, unknown>>
        deprecate_entry_ids: string[]
      }
      replay_decision?: "keep_replay" | "continue_replay"
      /** 用户显式选择的知识库；后端将元信息作为 once Context 提供给模型。 */
      kbIds?: number[]
      /**
       * 声明"会话在跑就把这条消息放进等待队列"。默认不排队、运行中直接报错：
       * 是否真的入队由服务端按运行状态判定（等待回答时发送即作答，不会被误排队）。
       */
      queueWhenRunning?: boolean
    },
  ): Promise<boolean> {
    this._ensureConnected()
    const initialChatState = useChatStore.getState()
    // 只有声明了 queueWhenRunning 的调用方才能把运行中提交交给服务端；其余调用方
    // 维持原有的本地拒绝，不把运行中的一轮打成失败。
    if (
      (initialChatState.isStreaming[sessionId] && extras?.queueWhenRunning !== true) ||
      initialChatState.activeCompactions[sessionId] != null ||
      initialChatState.pendingCompactions[sessionId] === true
    ) {
      initialChatState.addErrorMessage(sessionId, "当前回复尚未结束或对话正在整理，请稍后再发送。")
      return false
    }
    await this._ensureSessionIdleBeforeSend(sessionId)
    const currentChatState = useChatStore.getState()
    if (
      (currentChatState.isStreaming[sessionId] && extras?.queueWhenRunning !== true) ||
      currentChatState.activeCompactions[sessionId] != null ||
      currentChatState.pendingCompactions[sessionId] === true
    ) {
      currentChatState.addErrorMessage(sessionId, "当前回复尚未结束或对话正在整理，请稍后再发送。")
      return false
    }
    const wasStreaming = currentChatState.isStreaming[sessionId] === true
    const clientRequestId = createClientRequestId()
    this.pendingChatRequestIds.set(sessionId, clientRequestId)
    useChatStore.getState().addUserMessage(sessionId, message, clientRequestId)
    useChatStore.getState().setStreaming(sessionId, true)
    if (askuserAnswer && typeof askuserAnswer.tool_call_id === "string") {
      const { tool_call_id, ...rest } = askuserAnswer
      const current = useChatStore.getState().askAnswers[sessionId] ?? {}
      useChatStore.getState().setAskAnswers(sessionId, {
        ...current,
        [tool_call_id]: rest as { selections: Record<number, number[]>; custom: Record<number, string>; note?: string },
      })
    }
    useRuntimeStore.getState().addEvent(sessionId, {
      type: "chat:start",
      title: "User prompt sent",
      status: "running",
      detail: contentPreview(message),
    })
    if (!extras?.replay_decision) {
      this.pendingReplayMessages.set(sessionId, message)
      this.pendingReplayModes.set(sessionId, mode)
      this.pendingReplayKbIds.set(sessionId, extras?.kbIds)
    }
    const payload = {
      session_id: sessionId,
      message,
      client_request_id: clientRequestId,
      mode,
      askuser_answer: askuserAnswer,
      model: extras?.model,
      thinking_override: extras?.thinkingOverride,
      reasoning_level: extras?.reasoningLevel,
      whatif: extras?.whatif,
      replay_decision: extras?.replay_decision,
      kb_ids: extras?.kbIds,
      // 运行中提交不必由客户端挑命令：服务端按会话运行状态决定直接执行还是入队。
      queue_when_running: extras?.queueWhenRunning === true,
    }
    try {
      if (this._shouldWaitForJoinBeforeSend(sessionId)) {
        await this._ensureJoined(sessionId)
      }
      const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
        this.socket.timeout(30_000).emit(
          "chat:send",
          payload,
          (error: Error | null, ack: Record<string, unknown> | undefined) => {
            if (error) {
              reject(error)
              return
            }
            resolve(ack ?? {})
          },
        )
      })
      if (response.status === "queued") {
        // 服务端按运行状态把这条消息改道进了等待队列：撤掉乐观消息交给队列面板。
        // ack 里的 running 是服务端判定那一刻的快照，可能已经被这期间到达的
        // chat:end 顶掉，所以只拿它撤销我们的乐观流式置位（确认没有运行），
        // 不用它把流式标记顶上去——那会留下"正在生成"却没有运行可收尾。
        if (this.pendingChatRequestIds.get(sessionId) === clientRequestId) {
          this.pendingChatRequestIds.delete(sessionId)
        }
        this.pendingReplayMessages.delete(sessionId)
        this.pendingReplayModes.delete(sessionId)
        this.pendingReplayKbIds.delete(sessionId)
        const snapshot = parseQueueAck(response, sessionId).snapshot
        useChatStore.getState().removeOptimisticUserMessages(sessionId, [clientRequestId])
        if (response.running !== true) {
          useChatStore.getState().setStreaming(sessionId, false)
        }
        if (snapshot) useChatStore.getState().setQueueSnapshot(sessionId, snapshot)
        this._applyDesiredStreamTokens(sessionId)
        return true
      }
      if (response.status !== "accepted") {
        throw new Error(
          typeof response.message === "string" ? response.message : "消息未被服务端接受",
        )
      }
    } catch (error) {
      if (this.pendingChatRequestIds.get(sessionId) === clientRequestId) {
        this.pendingChatRequestIds.delete(sessionId)
      }
      useChatStore.getState().removeOptimisticUserMessages(sessionId, [clientRequestId])
      // 同 AgentSession.rollbackOptimisticSend：追加失败不结束已有运行，
      // 也不把期间已收到终态的运行重新置为 streaming。
      if (!wasStreaming) useChatStore.getState().setStreaming(sessionId, false)
      this._applyDesiredStreamTokens(sessionId)
      useChatStore
        .getState()
        .addErrorMessage(
          sessionId,
          error instanceof Error && error.message ? error.message : "消息发送失败，请重试",
        )
      return false
    }
    return true
  }

  private async _ensureSessionIdleBeforeSend(sessionId: string) {
    // 客户端已知有运行在跑时不能走这段"修好上一轮收尾"的停止逻辑：它发的 chat:stop
    // 会取消正在跑的那一轮并暂停消息队列。运行中提交交给服务端判定排队即可。
    if (useChatStore.getState().isStreaming[sessionId] ?? false) return
    const lastEndedAt = this.recentChatEndAt.get(sessionId) ?? 0
    if (Date.now() - lastEndedAt > 3000) {
      return
    }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const response = await this.stop(sessionId)
      const status = String(response.status ?? "")
      if (status === "idle" || status === "done" || status === "interrupted") {
        return
      }
      if (status !== "stopping") {
        return
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 150))
    }
  }

  /**
   * 队列命令的传输层：emitWithAck + 10s 超时，ack 交给共享的 parseQueueAck 解析。
   * 传输失败（超时/断线）直接 reject，由调用方决定是否用同一个幂等键重试。
   */
  private _emitQueueAck(
    sessionId: string,
    event: string,
    payload: Record<string, unknown>,
  ): Promise<QueueOperationResult> {
    this._ensureConnected()
    return new Promise<QueueOperationResult>((resolve, reject) => {
      this.socket.timeout(QUEUE_ACK_TIMEOUT_MS).emit(
        event,
        payload,
        (error: Error | null, ack: unknown) => {
          if (error) {
            reject(error)
            return
          }
          resolve(parseQueueAck(ack, sessionId))
        },
      )
    })
  }

  /**
   * 执行一条队列命令。
   *
   * ack 里的权威快照（`ok` 与 `conflict` 都带）在这里统一装进 store；`error`
   * 不带快照，本地队列保持不动。`retry` 用同一个 `client_request_id` 重发一次，
   * 服务端按 (session_id, client_request_id) 幂等，不会制造第二条等待消息。
   */
  private async _runQueueCommand(
    sessionId: string,
    event: string,
    payload: Record<string, unknown>,
    retry = false,
  ): Promise<QueueOperationResult> {
    try {
      const result = await this._emitQueueAck(sessionId, event, payload)
      this._applyQueueResult(sessionId, result)
      return result
    } catch (error) {
      if (retry) {
        try {
          const result = await this._emitQueueAck(sessionId, event, payload)
          this._applyQueueResult(sessionId, result)
          return result
        } catch {
          // 落到下面的统一失败结果
        }
      }
      return {
        ok: false,
        conflict: false,
        snapshot: null,
        message:
          error instanceof Error && error.message
            ? error.message
            : QUEUE_REQUEST_FAILED_MESSAGE,
      }
    }
  }

  private _applyQueueResult(sessionId: string, result: QueueOperationResult) {
    if (!result.snapshot) return
    useChatStore.getState().setQueueSnapshot(sessionId, result.snapshot)
  }

  /** 拉取权威队列快照（chat:queue:list）。 */
  queueSnapshot(sessionId: string) {
    return this._runQueueCommand(sessionId, "chat:queue:list", {
      session_id: sessionId,
    })
  }

  /**
   * 入队一条等待消息（chat:append，带 ack）。
   *
   * 等待消息只存在于队列面板，不再乐观写进聊天记录；空闲且未暂停时服务端会
   * 立刻把它跑起来。`clientRequestId` 由调用方生成一次，重试复用同一个值。
   */
  queueMessage(sessionId: string, message: string, clientRequestId?: string) {
    return this._runQueueCommand(
      sessionId,
      "chat:append",
      {
        session_id: sessionId,
        message,
        client_request_id: clientRequestId ?? createClientRequestId(),
      },
      true,
    )
  }

  /** 编辑一条等待消息；`expectedVersion` 是客户端看到的条目版本。 */
  updateQueuedMessage(
    sessionId: string,
    itemId: string,
    expectedVersion: number,
    content: string,
  ) {
    return this._runQueueCommand(sessionId, "chat:queue:update", {
      session_id: sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
      message: content,
    })
  }

  /** 重排等待消息；`orderedIds` 必须是当前 pending 条目 id 的完整集合。 */
  reorderQueuedMessages(sessionId: string, expectedRevision: number, orderedIds: string[]) {
    return this._runQueueCommand(sessionId, "chat:queue:reorder", {
      session_id: sessionId,
      expected_revision: expectedRevision,
      ordered_ids: orderedIds,
    })
  }

  /** 删除一条等待消息；不传版本时由服务端自行判定。 */
  cancelQueuedMessage(sessionId: string, itemId: string, expectedVersion?: number) {
    return this._runQueueCommand(sessionId, "chat:queue:cancel", {
      session_id: sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
    })
  }

  /** 立即补充：交给当前运行在下一个接收点消费。 */
  deliverQueuedMessage(sessionId: string, itemId: string, expectedVersion: number) {
    return this._runQueueCommand(sessionId, "chat:queue:deliver", {
      session_id: sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
    })
  }

  /** 继续执行：清除暂停，按当前顺序恢复逐条接续。 */
  resumeQueue(sessionId: string) {
    return this._runQueueCommand(sessionId, "chat:queue:resume", {
      session_id: sessionId,
    })
  }

  stop(sessionId: string) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.socket.timeout(35_000).emit(
        "chat:stop",
        { session_id: sessionId },
        (err: Error | null, response: Record<string, unknown> | undefined) => {
          if (err) {
            reject(err)
            return
          }
          const result = response ?? {}
          if (result.status !== "accepted") {
            useChatStore.getState().setCompactionPending(sessionId, false)
          }
          resolve(result)
        },
      )
    })
  }

  compact(sessionId: string) {
    const chatStore = useChatStore.getState()
    if (
      chatStore.isStreaming[sessionId] ||
      chatStore.activeCompactions[sessionId] != null ||
      chatStore.pendingCompactions[sessionId] === true
    ) {
      return Promise.resolve<Record<string, unknown>>({
        status: "error",
        message: "当前回复尚未结束或对话正在整理，请稍后再试。",
      })
    }
    chatStore.setCompactionPending(sessionId, true)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.socket.timeout(30_000).emit(
        "chat:compact",
        { session_id: sessionId },
        (err: Error | null, response: Record<string, unknown> | undefined) => {
          if (err) {
            useChatStore.getState().setCompactionPending(sessionId, false)
            reject(err)
            return
          }
          resolve(response ?? {})
        },
      )
    })
  }

  reconnect() {
    this.authBusyReconnect.cancel()
    this.socket.disconnect()
    this._requestConnect()
  }

  disconnect() {
    this.authBusyReconnect.cancel()
    this.socket.disconnect()
    useConnectionStore.getState().markDisconnected()
  }

  destroy() {
    this.detachNotificationIdentity?.()
    this.detachNotificationIdentity = null
    setTaskNotificationIdentity(null)
    this.authBusyReconnect.cancel()
    this.detachStartupGate?.()
    this.detachStartupGate = null
    this.startupGateHeld = false
    this.connectDeferred = false
    this.socket.removeAllListeners()
    this.socket.disconnect()
    useConnectionStore.getState().markDisconnected()
  }

  // biome-ignore lint/suspicious/noExplicitAny: socket.io listeners are event-specific and forwarded transparently.
  on(event: string, listener: (...args: any[]) => void) {
    this.socket.on(event, listener)
    return this
  }

  // biome-ignore lint/suspicious/noExplicitAny: socket.io listeners are event-specific and forwarded transparently.
  off(event: string, listener: (...args: any[]) => void) {
    this.socket.off(event, listener)
    return this
  }

  // biome-ignore lint/suspicious/noExplicitAny: generic emit for custom events.
  emit(event: string, data?: any) {
    this.socket.emit(event, data)
    return this
  }

  getSubscribedSession() {
    return this.subscribedSession
  }
}

export function bridgeSocketEvents(client: BladeClient, _stores?: unknown) {
  agentSocket?.destroy()
  const nextSocket = new AgentSocket(client)
  setAgentSocket(nextSocket)
  return nextSocket
}

function _isHiddenPath(filePath: string): boolean {
  return filePath.split("/").some((seg) => seg.startsWith("."))
}
