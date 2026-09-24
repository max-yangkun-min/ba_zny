/**
 * 聊天一致性夹具的共用部分：样本格式、协议级假服务端、四条路径的编排、结果归一化。
 *
 * 这里只认协议（socket 帧 + REST /turns 响应），不认任何一侧运行时的内部实现。
 * 每个运行时（agent-client 的 AgentSession、内置 Web 的 AgentSocket + chat-store）各自写一个
 * 薄适配器：把 FakeServer 暴露的 socket / REST 接进去，再把自己的状态导出成 RuntimeSnapshot。
 * 内置 Web 旧运行时删除后，只需删掉那一侧的适配器，本文件与样本原样保留。
 */
import { readdirSync, readFileSync } from "node:fs"
import { expect } from "vitest"
import type { ChatMessage } from "../../../src/schemas/message"
import type { TurnProjection } from "../../../src/schemas/projection"

export const SAMPLE_FORMAT = "blade-chat-consistency/v1"

// ---------------------------------------------------------------- 样本格式

export interface SocketFrame {
  /** socket 事件名：turn:events / chat:start / chat:end / chat:queue:updated / system:error … */
  event: string
  /** 事件载荷，原样交给客户端的 socket.on 回调。 */
  data: Record<string, unknown>
}

export interface TurnsPageResponse {
  turns: TurnProjection[]
  next_before: string | null
  current_mode: "planning" | "executing"
}

export interface HistorySnapshot {
  /** 服务端已发出（录制客户端已收到）的帧数 ≥ from_frames 时，GET /turns 返回这份响应（取满足条件的最后一份）。 */
  from_frames: number
  /** 手写样本：此刻已落盘的 session.jsonl 条目数（history.entries 的前缀长度）。 */
  entry_count?: number
  response: TurnsPageResponse
}

export interface ConsistencySample {
  format: typeof SAMPLE_FORMAT
  name: string
  title: string
  categories: string[]
  source: "handwritten" | "recorded"
  session_id: string
  frames: SocketFrame[]
  history: {
    /** 可选：落盘的 session.jsonl 条目（仅供排查与重新生成，测试不读）。 */
    entries?: unknown[]
    snapshots: HistorySnapshot[]
    /**
     * 可选：服务端每页回合数（GET /turns 的 limit）。缺省按 Go 的默认值 40。
     * 快照里存的是全量回合，FakeServer 按 Go pageBoundsWithCursor 的规则分页。
     */
    page_size?: number
  }
  paths: {
    /** 回放路径：客户端在服务端发出第 N 帧之前进入会话。 */
    replay_join_at?: number
    /** 断线路径：[断开时已收到的帧数, 重连时服务端已发出的帧数)，区间内的帧客户端收不到。 */
    reconnect_gap?: [number, number]
  }
}

const SAMPLES_DIR = new URL("./samples/", import.meta.url)
const RECORDED_DIR = new URL("./recorded/", import.meta.url)

function readSamplesFrom(dir: URL): ConsistencySample[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort()
  } catch {
    return []
  }
  return names.map((name) => {
    const sample = JSON.parse(readFileSync(new URL(name, dir), "utf8")) as ConsistencySample
    if (sample.format !== SAMPLE_FORMAT) {
      throw new Error(`${name}: 不认识的样本格式 ${String(sample.format)}`)
    }
    return sample
  })
}

/** 手写样本 + 录制样本（recorded/ 下有文件时自动纳入）。 */
export function loadSamples(): ConsistencySample[] {
  return [...readSamplesFrom(SAMPLES_DIR), ...readSamplesFrom(RECORDED_DIR)]
}

export function cloneSample(sample: ConsistencySample): ConsistencySample {
  return structuredClone(sample)
}

let runCounter = 0

/**
 * 换一个会话 id 重放同一份样本。内置 Web 的 session-store 有按会话 id 记账的模块级状态
 * （历史世代、实时修订号），每次运行用新 id，路径之间、测试之间互不串扰，与执行顺序无关。
 */
export function withFreshSessionId(sample: ConsistencySample): ConsistencySample {
  runCounter += 1
  const sessionId = `${sample.session_id}~${runCounter}`
  const copy = cloneSample(sample)
  copy.session_id = sessionId
  for (const frame of copy.frames) {
    if ("session_id" in frame.data) frame.data.session_id = sessionId
  }
  return copy
}

// ---------------------------------------------------------------- 假服务端

type Handler = (...args: unknown[]) => void
type AckCallback = (error: Error | null, response?: Record<string, unknown>) => void

/** 与 socket.io-client Socket 同形的最小实现，两侧运行时都直接拿它当 client.socket()。 */
export class FakeSocket {
  connected = false
  active = false
  readonly id = "fake-socket"
  readonly emitted: Array<{ event: string; data: unknown }> = []
  private readonly handlers = new Map<string, Set<Handler>>()
  readonly io = {
    on: (_event: string, _handler: Handler) => undefined,
  }

  constructor(private readonly server: FakeServer) {}

  on(event: string, handler: Handler): void {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
    }
    set.add(handler)
  }

  off(event: string, handler: Handler): void {
    this.handlers.get(event)?.delete(handler)
  }

  emit(event: string, data?: unknown): void {
    this.emitted.push({ event, data })
  }

  timeout(_ms: number) {
    return {
      emit: (event: string, data: Record<string, unknown>, callback: AckCallback) => {
        this.emitted.push({ event, data })
        this.server.handleCommand(event, data, callback)
      },
    }
  }

  connect(): void {
    if (this.connected) return
    this.connected = true
    this.fire("connect")
  }

  disconnect(): void {
    this.connected = false
  }

  removeAllListeners(): void {
    this.handlers.clear()
  }

  fire(event: string, ...args: unknown[]): void {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(...args)
  }
}

/** Go `DefaultTurnPageSize`。 */
const DEFAULT_PAGE_SIZE = 40

export interface FetchTurnsQuery {
  before?: string
  fromEntryId?: string
}

/**
 * 按样本重放的服务端。`cursor` 是服务端已经发出的帧数：REST 快照、订阅回放、
 * is_running、队列快照都按它计算，和客户端实际收到了哪些帧无关。
 */
export class FakeServer {
  readonly socket: FakeSocket
  cursor = 0
  /** false 时 REST 历史请求一律失败（纯流式对照用）。 */
  restAvailable = true
  readonly restCalls: Array<{ cursor: number; query: FetchTurnsQuery }> = []

  constructor(readonly sample: ConsistencySample) {
    this.socket = new FakeSocket(this)
  }

  get sessionId(): string {
    return this.sample.session_id
  }

  get frameCount(): number {
    return this.sample.frames.length
  }

  /** 服务端发出接下来的帧；客户端在线才收得到。 */
  emitUntil(target: number): void {
    while (this.cursor < target && this.cursor < this.frameCount) {
      const frame = this.sample.frames[this.cursor]
      this.cursor += 1
      if (this.socket.connected) this.deliver(frame)
    }
  }

  private deliver(frame: SocketFrame): void {
    const data = structuredClone(frame.data)
    if (frame.event === "turn:events") {
      this.socket.fire(frame.event, data, () => undefined)
      return
    }
    this.socket.fire(frame.event, data)
  }

  /** 网络断开：客户端收到 disconnect，之后服务端发的帧全部丢失。 */
  dropConnection(): void {
    if (!this.socket.connected) return
    this.socket.connected = false
    this.socket.fire("disconnect", "transport close")
  }

  /** 网络恢复：客户端收到 connect，按各自逻辑重新订阅 + 补数。 */
  restoreConnection(): void {
    if (this.socket.connected) return
    this.socket.connected = true
    this.socket.fire("connect")
  }

  isRunning(): boolean {
    let running = false
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      if (frame.event === "chat:start") running = true
      if (frame.event === "chat:end") running = false
    }
    return running
  }

  /** GET /api/sessions/:id 里的 status：按最近一次 chat:start / chat:end 推算。 */
  sessionStatus(): string {
    let status = "created"
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      if (frame.event === "chat:start") status = "running"
      if (frame.event === "chat:end") {
        const end = String(frame.data.status ?? "completed")
        status =
          end === "paused"
            ? "waiting_for_input"
            : end === "interrupted" || end === "failed"
              ? end
              : "completed"
      }
    }
    return status
  }

  /** bridge.get_event_buffer：上一次 chat:end 之后的原始事件，订阅时以 replayed=true 重发。 */
  replayBuffer(): Array<Record<string, unknown>> {
    let buffer: Array<Record<string, unknown>> = []
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      if (frame.event !== "turn:events") continue
      const events = (frame.data.events as Array<Record<string, unknown>> | undefined) ?? []
      for (const event of events) {
        buffer.push(event)
        if (event.type === "chat:end") buffer = []
      }
    }
    return structuredClone(buffer)
  }

  queueSnapshot(): Record<string, unknown> {
    let latest: Record<string, unknown> = {
      session_id: this.sessionId,
      revision: 0,
      paused: false,
      pause_reason: null,
      items: [],
    }
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      if (frame.event === "chat:queue:updated") latest = frame.data
    }
    return structuredClone(latest)
  }

  historyResponse(): TurnsPageResponse {
    let chosen: HistorySnapshot | undefined
    for (const snapshot of this.sample.history.snapshots) {
      if (snapshot.from_frames <= this.cursor) chosen = snapshot
    }
    if (!chosen) return { turns: [], next_before: null, current_mode: "executing" }
    return structuredClone(chosen.response)
  }

  /**
   * GET /api/sessions/:id/turns，与 Go `Turns` 处理器同一规则：
   * - from_entry_id：从这条回合到最新的整段窗口（不分页），找不到回 404；
   * - 其余按 page_size 分页：默认最新一页，before 取游标之前的一页，游标找不到回 409；
   * - next_before 是本页第一条回合的 id，前面已经没有回合时为 null。
   */
  async fetchTurnsPage(query: FetchTurnsQuery = {}): Promise<TurnsPageResponse> {
    this.restCalls.push({ cursor: this.cursor, query })
    if (!this.restAvailable) throw Object.assign(new Error("network unavailable"), { status: 0 })
    const response = this.historyResponse()
    if (query.fromEntryId) {
      const index = response.turns.findIndex((turn) => turn.turn_id === query.fromEntryId)
      if (index < 0) {
        throw Object.assign(new Error("entry_not_found"), { status: 404 })
      }
      return {
        ...response,
        turns: response.turns.slice(index),
        next_before: index > 0 ? query.fromEntryId : null,
      }
    }
    let end = response.turns.length
    if (query.before !== undefined) {
      end = response.turns.findIndex((turn) => turn.turn_id === query.before)
      if (end < 0) throw Object.assign(new Error("cursor_invalid"), { status: 409 })
    }
    const start = Math.max(0, end - (this.sample.history.page_size ?? DEFAULT_PAGE_SIZE))
    const turns = response.turns.slice(start, end)
    return { ...response, turns, next_before: start > 0 && turns.length > 0 ? turns[0].turn_id : null }
  }

  handleCommand(event: string, data: Record<string, unknown>, callback: AckCallback): void {
    queueMicrotask(() => {
      if (event === "session:subscribe") {
        if (data.mode === "status") {
          callback(null, { ok: true, is_running: this.isRunning() })
          return
        }
        // replay_and_subscribe：先把当前运行的缓冲原样重发给这个连接，再回订阅应答。
        const replay = this.replayBuffer()
        if (replay.length > 0 && this.socket.connected) {
          this.socket.fire(
            "turn:events",
            { session_id: this.sessionId, events: replay, replayed: true },
            () => undefined,
          )
        }
        callback(null, { ok: true, is_running: this.isRunning() })
        return
      }
      if (event === "chat:queue:list") {
        callback(null, { status: "ok", ...this.queueSnapshot() })
        return
      }
      callback(null, { status: "accepted" })
    })
  }
}

/**
 * 让异步补数落地。假 REST 与 ack 都在 microtask 里完成，一次宏任务边界就能把整条 microtask 链
 * 排空；多留两轮余量给两侧运行时内部的 Promise 串联（实测 1 轮已稳定）。
 */
export async function settle(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

// ---------------------------------------------------------------- 路径

export type PathName =
  | "live"
  | "history"
  | "reconnect"
  | "replay"
  /** 附加对照：REST 在进入会话后全部失败，只看流式投影的结果。 */
  | "stream-only"

export const CONVERGED_PATHS: PathName[] = ["live", "history", "reconnect", "replay"]

/** 运行时适配器：把 FakeServer 接进某个运行时，再把状态导出成统一形态。 */
export interface RuntimeAdapter<S> {
  /** 进入会话：订阅房间、加载历史（各运行时自己的现有流程）。 */
  open(server: FakeServer): void | Promise<void>
  snapshot(): S
  /**
   * 「加载更早一页」（各运行时现有的向上翻页入口）。返回这次用的游标；已经没有更早的页时
   * 返回 null，且不发请求。
   */
  loadOlder(): Promise<string | null>
  dispose(): void
}

export interface PathOptions {
  /** 在这一帧（服务端已发出的帧数）停下并返回，用于比较运行中的中间态。 */
  stopAt?: number
  /** 收集每次「加载更早一页」用的游标（按先后顺序）。 */
  olderCursors?: string[]
}

/** 翻页上限：样本最多几十个回合，超过说明游标没有前进（死循环）。 */
const MAX_OLDER_PAGES = 20

/** 能在 stopAt 这一刻做运行中对照的路径（断线、回放都已经完成衔接）。 */
export function supportsCheckpoint(sample: ConsistencySample, path: PathName, stopAt: number): boolean {
  if (path === "live") return true
  if (path === "reconnect") {
    const gap = sample.paths.reconnect_gap
    return gap !== undefined && gap[1] <= stopAt
  }
  if (path === "replay") {
    const join = sample.paths.replay_join_at
    return join !== undefined && join <= stopAt
  }
  return false
}

export function pathApplies(sample: ConsistencySample, path: PathName): boolean {
  if (path === "reconnect") return sample.paths.reconnect_gap !== undefined
  if (path === "replay") return sample.paths.replay_join_at !== undefined
  return true
}

async function deliverFrames(server: FakeServer, until: number): Promise<void> {
  while (server.cursor < until) {
    server.emitUntil(server.cursor + 1)
    await settle()
  }
}

/**
 * 按一条路径把样本喂给运行时，返回最终（或 stopAt 时刻的）归一化状态。
 * 每一帧之后都等异步补数落地——模拟"REST 很快"的网络，结果与时序无关、可重复。
 */
export async function runPath<S>(
  sample: ConsistencySample,
  path: PathName,
  createAdapter: () => RuntimeAdapter<S>,
  options: PathOptions = {},
): Promise<S> {
  const server = new FakeServer(withFreshSessionId(sample))
  const end = options.stopAt ?? server.frameCount
  const adapter = createAdapter()
  try {
    switch (path) {
      case "live":
      case "stream-only": {
        await adapter.open(server)
        await settle()
        if (path === "stream-only") server.restAvailable = false
        await deliverFrames(server, end)
        break
      }
      case "history": {
        server.emitUntil(server.frameCount)
        await adapter.open(server)
        await settle()
        break
      }
      case "reconnect": {
        const gap = sample.paths.reconnect_gap
        if (!gap) throw new Error(`${sample.name} 没有声明 reconnect_gap`)
        const [dropAt, restoreAt] = gap
        await adapter.open(server)
        await settle()
        await deliverFrames(server, dropAt)
        server.dropConnection()
        await settle()
        server.emitUntil(restoreAt)
        server.restoreConnection()
        await settle()
        await deliverFrames(server, end)
        break
      }
      case "replay": {
        const joinAt = sample.paths.replay_join_at
        if (joinAt === undefined) throw new Error(`${sample.name} 没有声明 replay_join_at`)
        server.emitUntil(joinAt)
        await adapter.open(server)
        await settle()
        await deliverFrames(server, end)
        break
      }
    }
    await settle()
    // 窗口外还有更早的回合（多页历史）时一路向上翻到头：四条路径最终都是全量，比对才有意义；
    // 翻页本身的正确性（不丢、不重、不乱序、游标）由专门的用例检查 olderCursors。
    for (let page = 0; ; page += 1) {
      if (page >= MAX_OLDER_PAGES) throw new Error(`${sample.name}: 翻了 ${page} 页游标仍未到头`)
      const cursor = await adapter.loadOlder()
      if (cursor === null) break
      options.olderCursors?.push(cursor)
      await settle()
    }
    return adapter.snapshot()
  } finally {
    adapter.dispose()
  }
}

/** 同一份样本去掉分页（每页按 Go 默认 40 个回合，样本里一页装得下）：多页用例的全量参照。 */
export function withoutPaging(sample: ConsistencySample): ConsistencySample {
  const copy = cloneSample(sample)
  copy.history = { ...copy.history, page_size: undefined }
  return copy
}

/**
 * 一路向上翻页时预期用到的游标：最新一页的第一条、再往前一页的第一条……直到第一页。
 * turnIds 是进入会话那一刻服务端的全量回合 id（按顺序）。
 */
export function expectedOlderCursors(turnIds: readonly string[], pageSize: number): string[] {
  const cursors: string[] = []
  for (let start = turnIds.length - pageSize; start > 0; start -= pageSize) {
    cursors.push(turnIds[start])
  }
  return cursors
}

/** 运行中对照的停止点：已发出的帧数，包含最后一轮收尾批次（含原始 chat:end 的 turn:events），停在外层 chat:end 帧之前。 */
export function lastRunCheckpoint(sample: ConsistencySample): number {
  for (let index = sample.frames.length - 1; index >= 0; index -= 1) {
    const frame = sample.frames[index]
    if (frame.event !== "turn:events") continue
    const events = (frame.data.events as Array<{ type?: string }> | undefined) ?? []
    if (events.some((event) => event.type === "chat:end")) return index + 1
  }
  return sample.frames.length
}

// ---------------------------------------------------------------- 归一化

/** 与渲染无关、每条路径天然不同的字段：时间与耗时、客户端自赋的渲染 id。 */
const UNSTABLE_KEYS = new Set([
  "timestamp",
  "duration_ms",
  "render_id",
  "started_at",
  "first_token_ms",
  "stream_duration_ms",
  "first_token_delivery_ms",
])

/** 递归去掉 null / undefined 字段与不稳定字段：REST 响应把缺省字段写成 null，流式投影直接省略。 */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (UNSTABLE_KEYS.has(key)) continue
      const item = (value as Record<string, unknown>)[key]
      if (item === null || item === undefined) continue
      result[key] = canonical(item)
    }
    return result
  }
  return value
}

const ERROR_ANCHOR = /^(error-anchor:.*):\d+$/

/**
 * 聊天消息的语义形态：按所属回路（loop_name）分组，组内保持顺序；去掉时间戳类字段，
 * 错误气泡锚点固定到失败回合。
 *
 * 为什么按回路分组：实时投影里父回路的回合会在子回路结束后重新编号，排到子回路消息之后，
 * 历史投影则按落盘顺序排在前面。两侧渲染层（内置 Web MessageList、agent-react MessageList）
 * 都只在主列表展示 root 回路，子回路在父工具卡片里单独展示，所以回路之间的交错顺序不影响
 * 用户看到的内容；回路内部的顺序与内容仍然逐条比较。
 */
export function normalizeMessages(messages: readonly ChatMessage[]): Record<string, unknown[]> {
  const byLoop: Record<string, unknown[]> = {}
  for (const message of messages) {
    const copy = { ...message } as Record<string, unknown>
    if (typeof copy.entry_id === "string") {
      copy.entry_id = copy.entry_id.replace(ERROR_ANCHOR, "$1")
    }
    const loop = message.loop_name ?? "root"
    const group = byLoop[loop] ?? []
    group.push(canonical(copy))
    byLoop[loop] = group
  }
  return byLoop
}

/**
 * 语义视图 = SessionState 的全部字段减去下面的排除表（不是手挑白名单）。
 * 每个排除项都写明理由；tests/chat-consistency.test.ts 的完整性断言会枚举 SessionState 当前所有键，
 * 以后新增字段而没有归类（放进 SEMANTIC_FIELDS 或这里）时测试失败。
 */
export const SESSION_STATE_EXCLUDED = {
  sessionId: "会话标识：每次运行都换新 id（withFreshSessionId），不是会话内容。",
  turns: "原始投影列表：带投影序号 sequence 与流式合成的标记 id，用户看到的内容由 messages（它的物化结果）比对。",
  connection: "Socket 连接状态：同一 client 下所有会话共享，断线路径本来就经历过不同的连接状态，不是会话语义。",
  historyRevision: "历史窗口提交次数：进入会话的时机不同，对账次数天然不同；只作界面刷新信号，不是会话内容。",
  timelineRevision: "timeline 被外部改写的次数：同上，是导航目录的作废信号，不是会话内容。",
  compactionPending: "本端发起的手动整理的在途标记：只存在于发起整理的那个客户端，服务端事件里没有，不是会话内容。",
} as const

/** 参与比对的 SessionState 字段；两侧适配器都必须按这张表导出（内置 Web 的来源见其测试文件）。 */
export const SEMANTIC_FIELDS = [
  "messages",
  "isStreaming",
  "status",
  "mode",
  "errorMessage",
  "askAnswers",
  "agentLoops",
  "activeCompaction",
  "replay",
  "queue",
  "workflowRuns",
  "viewerRole",
  "nextBefore",
  "loadingOlder",
] as const

export type SemanticField = (typeof SEMANTIC_FIELDS)[number]
export type SemanticView = Record<SemanticField, unknown>

/** 从适配器快照里取出语义视图（快照上多余的字段，如渲染计划，不带进来）。 */
export function semanticView(snapshot: SemanticView): SemanticView {
  const view = {} as SemanticView
  for (const field of SEMANTIC_FIELDS) view[field] = snapshot[field]
  return view
}

/**
 * 队列快照里用户可见的字段（SessionQueuePanel 的暂停说明与投递错误、ChatView / AgentChat 用
 * updated_at 判断草稿是否过期）。取值来源：AgentSession 为 SessionState.queue，内置 Web 为
 * chat-store.queues[sessionId]；两侧都原样保存服务端 chat:queue:updated 广播或 chat:queue:list
 * 应答（经 parseQueueAck）的快照。session_id 每次运行都换新（withFreshSessionId），不参与比对；
 * created_at 没有消费方。
 */
export interface QueueItemView {
  id: string
  content: string
  status: string
  version: number
  position: number
  updated_at: string
  target_run_id?: string
  error?: string
}

export interface QueueView {
  revision: number
  paused: boolean
  pause_reason: string | null
  items: QueueItemView[]
}

interface QueueSource {
  revision: number
  paused: boolean
  pause_reason?: string | null
  items: ReadonlyArray<QueueItemView>
}

export function normalizeQueue(queue: QueueSource | undefined): QueueView | null {
  if (!queue) return null
  return {
    revision: queue.revision,
    paused: queue.paused,
    pause_reason: queue.pause_reason ?? null,
    items: queue.items.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
      version: item.version,
      position: item.position,
      updated_at: item.updated_at,
      ...(item.target_run_id !== undefined ? { target_run_id: item.target_run_id } : {}),
      ...(item.error !== undefined ? { error: item.error } : {}),
    })),
  }
}

// ---------------------------------------------------------------- 破坏样本（证明夹具能抓到差异）

/** 丢掉第 index 个 turn:events 帧里的第 eventIndex 个原始事件（模拟服务端漏发一次投影更新）。 */
export function dropRawEvent(sample: ConsistencySample, predicate: (event: { type: string; payload: Record<string, unknown> }) => boolean): ConsistencySample {
  const copy = cloneSample(sample)
  for (const frame of copy.frames) {
    if (frame.event !== "turn:events") continue
    const events = frame.data.events as Array<{ type: string; payload: Record<string, unknown> }>
    const index = events.findIndex(predicate)
    if (index >= 0) {
      events.splice(index, 1)
      return copy
    }
  }
  throw new Error(`${sample.name}: 没有匹配的原始事件可以丢`)
}

/**
 * 在「服务端已发出 frameIndex 帧」时可见的历史快照里多塞一条重复回合（换一个 id）：
 * 模拟进入会话 / 重连时历史与回放合并出错。
 */
export function injectPhantomTurnBefore(sample: ConsistencySample, frameIndex: number): ConsistencySample {
  const copy = cloneSample(sample)
  let target: HistorySnapshot | undefined
  for (const snapshot of copy.history.snapshots) {
    if (snapshot.from_frames <= frameIndex) target = snapshot
  }
  const source = target?.response.turns.find((turn) => turn.role === "user")
  if (!target || !source) throw new Error(`${sample.name}: 第 ${frameIndex} 帧之前的历史里没有用户发言`)
  target.response.turns.push({
    ...structuredClone(source),
    id: "phantom-turn",
    turn_id: "phantom-turn",
    sequence: Math.max(...target.response.turns.map((turn) => turn.sequence)) + 1,
  })
  return copy
}

/** 篡改最终历史快照里某个工具调用的状态（模拟历史物化算错）。 */
export function corruptFinalHistoryToolStatus(
  sample: ConsistencySample,
  toolCallId: string,
  status: TurnProjection["tool_calls"][number]["status"],
): ConsistencySample {
  const copy = cloneSample(sample)
  const final = copy.history.snapshots.at(-1)
  const toolCall = final?.response.turns
    .flatMap((turn) => turn.tool_calls)
    .find((candidate) => candidate.id === toolCallId)
  if (!toolCall) throw new Error(`${sample.name}: 最终历史里没有 ${toolCallId}`)
  toolCall.status = status
  return copy
}

// ---------------------------------------------------------------- 失败信息

/** 两份归一化结果之间的紧凑差异（每行一个字段路径），用作断言消息，失败时一眼看出差在哪。 */
export function compactDiff(actual: unknown, expected: unknown, limit = 40): string {
  const lines: string[] = []
  const walk = (left: unknown, right: unknown, path: string) => {
    if (lines.length >= limit) return
    if (JSON.stringify(left) === JSON.stringify(right)) return
    if (left && right && typeof left === "object" && typeof right === "object") {
      const keys = new Set([...Object.keys(left as object), ...Object.keys(right as object)])
      for (const key of keys) {
        walk((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], `${path}.${key}`)
      }
      return
    }
    const show = (value: unknown) => {
      const text = JSON.stringify(value)
      return text === undefined ? "(缺失)" : text.length > 120 ? `${text.slice(0, 120)}…` : text
    }
    lines.push(`${path || "(根)"}: ${show(left)} ≠ ${show(right)}`)
  }
  walk(actual, expected, "")
  return lines.join("\n")
}

// ---------------------------------------------------------------- 已知缺陷的精确收窄

/**
 * 一处已登记的已知不一致。归一化是「成对」的：拿到一组两侧结果，只在一侧呈现出已登记的那种
 * 缺失 / 错误形态、另一侧是正确形态时，才把缺陷那一侧改成另一侧的值；两侧都有值时照常精确比较，
 * 不会把不同的真实值（例如 completed 与 failed）归成同一个。另外要求这处差异「仍然存在」，
 * 缺陷修好时测试失败，提醒删掉登记——登记项不会变成永久豁免。
 */
export interface KnownDefect {
  /** GitHub issue 编号，例如 "#3070"。 */
  issue: string
  reason: string
  normalizePair: (actual: unknown, expected: unknown) => [unknown, unknown]
}

export interface ComparedPair {
  label: string
  actual: unknown
  expected: unknown
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function applyDefects(
  pair: ComparedPair,
  defects: readonly KnownDefect[],
  skip?: KnownDefect,
): [unknown, unknown] {
  let actual = structuredClone(canonical(pair.actual))
  let expected = structuredClone(canonical(pair.expected))
  for (const defect of defects) {
    if (defect === skip) continue
    ;[actual, expected] = defect.normalizePair(actual, expected)
  }
  return [canonical(actual), canonical(expected)]
}

/**
 * 严格比对一组结果；登记了已知缺陷时只放宽各自那一处已知缺失 / 错误，并逐条确认每项登记仍然必要
 * （去掉它之后至少有一组结果不一致）。
 */
export function expectConsistent(
  pairs: readonly ComparedPair[],
  defects: readonly KnownDefect[] = [],
): void {
  for (const pair of pairs) {
    const [actual, expected] = applyDefects(pair, defects)
    expect(actual, `${pair.label}\n${compactDiff(actual, expected)}`).toEqual(expected)
  }
  for (const defect of defects) {
    const stillDiffers = pairs.some((pair) => {
      const [actual, expected] = applyDefects(pair, defects, defect)
      return !sameValue(actual, expected)
    })
    expect(
      stillDiffers,
      `已知缺陷 ${defect.issue} 在这项比对里已不再出现，像是修好了：请删除对应登记。\n${defect.reason}`,
    ).toBe(true)
  }
}


// ---------------------------------------------------------------- 多页历史

/**
 * 多页历史用例（两侧共用）：每条路径进入会话后一路「加载更早一页」，检查
 * - 游标：历史路径与服务端全量回合按 page_size 推算的游标逐页一致；每条路径用到的游标都是真实回合 id、
 *   严格往前、不重复，最后到头（nextBefore 为 null）；
 * - 结果：翻完之后与不分页的历史参照一致（不丢、不重、不乱序），root 消息的 entry_id 不重复。
 */
export async function expectOlderPagesConsistent<S extends SemanticView>(
  sample: ConsistencySample,
  createAdapter: () => RuntimeAdapter<S>,
): Promise<void> {
  const pageSize = sample.history.page_size
  if (!pageSize) throw new Error(`${sample.name} 没有声明 history.page_size`)
  const reference = semanticView(await runPath(withoutPaging(sample), "history", createAdapter))
  const allTurnIds = (sample.history.snapshots.at(-1)?.response.turns ?? []).map((turn) => turn.turn_id)
  const expectedHistoryCursors = expectedOlderCursors(allTurnIds, pageSize)
  expect(expectedHistoryCursors.length, "多页样本至少要翻两页").toBeGreaterThanOrEqual(2)

  for (const path of CONVERGED_PATHS) {
    if (!pathApplies(sample, path)) continue
    const cursors: string[] = []
    const result = await runPath(sample, path, createAdapter, { olderCursors: cursors })
    if (path === "history") {
      expect(cursors, "历史路径逐页的游标").toEqual(expectedHistoryCursors)
    }
    const positions = cursors.map((cursor) => allTurnIds.indexOf(cursor))
    expect(positions.every((position) => position > 0), `${path}：游标都应是真实回合 id`).toBe(true)
    expect(
      positions.every((position, index) => index === 0 || position < positions[index - 1]),
      `${path}：游标应严格往前、不重复（${cursors.join(" → ")}）`,
    ).toBe(true)
    const view = semanticView(result)
    expect(view.nextBefore ?? null, `${path}：翻到头后没有更早的页`).toBeNull()
    const rootIds = ((view.messages as Record<string, Array<{ entry_id?: string }>>).root ?? [])
      .map((message) => message.entry_id)
      .filter((id): id is string => typeof id === "string")
    expect(new Set(rootIds).size, `${path}：root 消息不重复`).toBe(rootIds.length)
    expect(view, `${path} vs 不分页历史\n${compactDiff(view, reference)}`).toEqual(reference)
  }
}
