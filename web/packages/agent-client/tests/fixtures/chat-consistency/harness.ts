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

  /** GET /api/sessions/:id/turns。from_entry_id 找不到时和 Go 一样回 404。 */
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
    if (query.before) {
      const index = response.turns.findIndex((turn) => turn.turn_id === query.before)
      return { ...response, turns: index > 0 ? response.turns.slice(0, index) : [], next_before: null }
    }
    return response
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
  dispose(): void
}

export interface PathOptions {
  /** 在这一帧（服务端已发出的帧数）停下并返回，用于比较运行中的中间态。 */
  stopAt?: number
}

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
    return adapter.snapshot()
  } finally {
    adapter.dispose()
  }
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
 * 错误气泡锚点里的 Date.now() 也去掉。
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

type MessageLike = Record<string, unknown>
type ViewLike = Record<string, unknown>

function asView(value: unknown): ViewLike | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ViewLike) : null
}

/** 对一个字段做成对变换（两侧都是对象时才处理）。 */
function pairField(
  actual: unknown,
  expected: unknown,
  field: string,
  transform: (left: unknown, right: unknown) => [unknown, unknown],
): [unknown, unknown] {
  const left = asView(actual)
  const right = asView(expected)
  if (!left || !right) return [actual, expected]
  const [nextLeft, nextRight] = transform(left[field], right[field])
  return [{ ...left, [field]: nextLeft }, { ...right, [field]: nextRight }]
}

/** 按位置成对变换消息：messages 按回路、同下标配对；renderPlan 按块下标、块内消息下标配对。 */
function pairMessages(
  actual: unknown,
  expected: unknown,
  transform: (left: MessageLike, right: MessageLike) => [MessageLike, MessageLike],
): [unknown, unknown] {
  const pairLists = (left: unknown, right: unknown): [unknown, unknown] => {
    if (!Array.isArray(left) || !Array.isArray(right)) return [left, right]
    const nextLeft = [...left]
    const nextRight = [...right]
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      ;[nextLeft[index], nextRight[index]] = transform(left[index] as MessageLike, right[index] as MessageLike)
    }
    return [nextLeft, nextRight]
  }
  let [a, e] = pairField(actual, expected, "messages", (left, right) => {
    const leftGroups = asView(left)
    const rightGroups = asView(right)
    if (!leftGroups || !rightGroups) return [left, right]
    const nextLeft: ViewLike = { ...leftGroups }
    const nextRight: ViewLike = { ...rightGroups }
    for (const loop of Object.keys(leftGroups)) {
      if (!(loop in rightGroups)) continue
      ;[nextLeft[loop], nextRight[loop]] = pairLists(leftGroups[loop], rightGroups[loop])
    }
    return [nextLeft, nextRight]
  })
  ;[a, e] = pairField(a, e, "renderPlan", (left, right) => {
    if (!Array.isArray(left) || !Array.isArray(right)) return [left, right]
    const nextLeft = [...left]
    const nextRight = [...right]
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const leftBlock = left[index] as ViewLike
      const rightBlock = right[index] as ViewLike
      const [leftMessages, rightMessages] = pairLists(leftBlock.messages, rightBlock.messages)
      nextLeft[index] = { ...leftBlock, messages: leftMessages }
      nextRight[index] = { ...rightBlock, messages: rightMessages }
    }
    return [nextLeft, nextRight]
  })
  return [a, e]
}

/** 缺陷一侧呈现 isWrong 形态、另一侧是正确形态（isRight）时，把缺陷一侧改成另一侧的值。 */
function fillKnownGap<T>(
  left: T,
  right: T,
  isWrong: (value: T, other: T) => boolean,
  isRight: (value: T, other: T) => boolean,
): [T, T] {
  if (isWrong(left, right) && isRight(right, left)) return [right, right]
  if (isWrong(right, left) && isRight(left, right)) return [left, left]
  return [left, right]
}

function reformatJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.stringify(JSON.parse(value))
  } catch {
    return value
  }
}

function isAskToolName(name: unknown): boolean {
  return typeof name === "string" && name.split(":").pop() === "AskUserQuestion"
}

/** #3070 的暂停覆盖形态：工具名与显示名都被改写成 pause_tool_data.name（带 provider 前缀）。 */
const PAUSE_OVERWRITTEN_NAME = "builtin:AskUserQuestion"

/**
 * #3070：chat:end(paused) 时 ClientProjectionBuilder.onChatEnd → applyAskUserPauseToTurn 用
 * pause_tool_data 覆盖提问工具调用。只处理两侧都有的同一个提问工具调用：
 * - 一侧工具名 / 显示名是覆盖形态 builtin:AskUserQuestion、另一侧是正常名字时，覆盖一侧取另一侧的值；
 * - 一侧回合状态 paused、另一侧 completed 时，paused 一侧取 completed；
 * - arguments / result / 块 content 的 JSON 书写格式（紧凑 ↔ Python json.dumps 带空格；历史接口在作答
 *   前后也会换格式）两侧都按解析后的值重写，这是保值变换，不同的参数内容仍然不相等。
 */
export const ASK_PAUSE_OVERWRITE: KnownDefect = {
  issue: "#3070",
  reason: "提问暂停时流式投影用 pause_tool_data 覆盖工具调用，工具名、显示名、参数格式与回合状态和历史不同。",
  normalizePair: (actual, expected) =>
    pairMessages(actual, expected, (left, right) => {
      const callsOf = (message: MessageLike) =>
        Array.isArray(message.tool_calls) ? (message.tool_calls as MessageLike[]) : []
      const leftAsk = callsOf(left).filter((call) => isAskToolName(call.name))
      const rightAsk = new Map(callsOf(right).filter((call) => isAskToolName(call.name)).map((call) => [call.id, call]))
      const shared = leftAsk.filter((call) => rightAsk.has(call.id))
      if (shared.length === 0) return [left, right]
      const ids = new Set(shared.map((call) => call.id))
      const leftCalls = new Map(shared.map((call) => [call.id, call]))
      const fixCall = (call: MessageLike, other: MessageLike | undefined): MessageLike => {
        if (!ids.has(call.id) || !other) return call
        const overwritten = call.name === PAUSE_OVERWRITTEN_NAME && call.display_name === PAUSE_OVERWRITTEN_NAME
        const otherNormal = other.name !== PAUSE_OVERWRITTEN_NAME
        return {
          ...call,
          ...(overwritten && otherNormal ? { name: other.name, display_name: other.display_name } : {}),
          arguments: reformatJson(call.arguments),
          result: reformatJson(call.result),
        }
      }
      const fixBlock = (block: MessageLike, otherBlocks: MessageLike[]): MessageLike => {
        if (!ids.has(block.tool_call_id)) return block
        const other = otherBlocks.find(
          (candidate) => candidate.tool_call_id === block.tool_call_id && candidate.type === block.type,
        )
        const overwritten = block.tool_name === PAUSE_OVERWRITTEN_NAME && block.display_name === PAUSE_OVERWRITTEN_NAME
        return {
          ...block,
          ...(overwritten && other && other.tool_name !== PAUSE_OVERWRITTEN_NAME
            ? { tool_name: other.tool_name, display_name: other.display_name }
            : {}),
          content: reformatJson(block.content),
        }
      }
      const blocksOf = (message: MessageLike) => (Array.isArray(message.blocks) ? (message.blocks as MessageLike[]) : [])
      const [leftStatus, rightStatus] = fillKnownGap(
        left.status,
        right.status,
        (value) => value === "paused",
        (value) => value === "completed",
      )
      return [
        {
          ...left,
          status: leftStatus,
          tool_calls: callsOf(left).map((call) => fixCall(call, rightAsk.get(call.id))),
          blocks: blocksOf(left).map((block) => fixBlock(block, blocksOf(right))),
        },
        {
          ...right,
          status: rightStatus,
          tool_calls: callsOf(right).map((call) => fixCall(call, leftCalls.get(call.id))),
          blocks: blocksOf(right).map((block) => fixBlock(block, blocksOf(left))),
        },
      ]
    }),
}

/**
 * #3071：根回路作答的 loop:ask_user_answer 不带 entry_id / answer_data，一直在线的客户端在本轮
 * 结束前拿不到所选选项。只在一侧缺少某个提问的作答、另一侧有时补上；两侧都有作答时照常比较选项。
 */
export const ROOT_ANSWER_WITHOUT_DATA: KnownDefect = {
  issue: "#3071",
  reason: "根回路作答事件不带 answer_data，实时路径的 askAnswers 与从 REST 进入的客户端不同。",
  normalizePair: (actual, expected) =>
    pairField(actual, expected, "askAnswers", (left, right) => {
      const leftAnswers = asView(left) ?? {}
      const rightAnswers = asView(right) ?? {}
      const nextLeft = { ...leftAnswers }
      const nextRight = { ...rightAnswers }
      for (const id of Object.keys(rightAnswers)) if (!(id in leftAnswers)) nextLeft[id] = rightAnswers[id]
      for (const id of Object.keys(leftAnswers)) if (!(id in rightAnswers)) nextRight[id] = leftAnswers[id]
      return [nextLeft, nextRight]
    }),
}

/**
 * #3072：AgentSession._handleSystemError 把 system:error 物化成 role=error 消息，只存在于收到
 * 这条事件的路径。只在一侧某个回路有 role=error 消息、另一侧该回路一条都没有时去掉；两侧都有时照常比较。
 */
export const SESSION_ERROR_MESSAGE: KnownDefect = {
  issue: "#3072",
  reason: "system:error 物化的 role=error 消息只在实时/回放路径存在，历史与运行结束后才重连的客户端没有。",
  normalizePair: (actual, expected) =>
    pairField(actual, expected, "messages", (left, right) => {
      const leftGroups = asView(left)
      const rightGroups = asView(right)
      if (!leftGroups || !rightGroups) return [left, right]
      const nextLeft: ViewLike = { ...leftGroups }
      const nextRight: ViewLike = { ...rightGroups }
      const isError = (message: unknown) => (message as MessageLike).role === "error"
      for (const loop of new Set([...Object.keys(leftGroups), ...Object.keys(rightGroups)])) {
        const leftList = (leftGroups[loop] as unknown[] | undefined) ?? []
        const rightList = (rightGroups[loop] as unknown[] | undefined) ?? []
        const leftHas = leftList.some(isError)
        const rightHas = rightList.some(isError)
        if (leftHas && !rightHas) nextLeft[loop] = leftList.filter((message) => !isError(message))
        if (rightHas && !leftHas) nextRight[loop] = rightList.filter((message) => !isError(message))
      }
      return [nextLeft, nextRight]
    }),
}

function isPlainTextResult(result: unknown): boolean {
  if (typeof result !== "string") return false
  try {
    JSON.parse(result)
    return false
  } catch {
    return true
  }
}

/**
 * #3069：tool:result:done 的 is_error 被 ClientProjectionBuilder.onToolResultDone 忽略。只处理两侧
 * 同一个工具调用、结果为同一段纯文本（非 JSON）、一侧 done 一侧 error 的情形，done 一侧取 error；
 * JSON 结果、其它状态组合照常比较。
 */
export const TOOL_IS_ERROR_IGNORED: KnownDefect = {
  issue: "#3069",
  reason: "纯文本失败结果带 is_error=true 时，流式显示成功（done），历史显示失败（error）。",
  normalizePair: (actual, expected) =>
    pairMessages(actual, expected, (left, right) => {
      if (!Array.isArray(left.tool_calls) || !Array.isArray(right.tool_calls)) return [left, right]
      const rightCalls = new Map((right.tool_calls as MessageLike[]).map((call) => [call.id, call]))
      const fixed = new Map<unknown, string>()
      for (const call of left.tool_calls as MessageLike[]) {
        const other = rightCalls.get(call.id)
        if (!other || call.result !== other.result || !isPlainTextResult(call.result)) continue
        const statuses = new Set([call.status, other.status])
        if (statuses.size === 2 && statuses.has("done") && statuses.has("error")) fixed.set(call.id, "error")
      }
      if (fixed.size === 0) return [left, right]
      const apply = (message: MessageLike) => ({
        ...message,
        tool_calls: (message.tool_calls as MessageLike[]).map((call) =>
          fixed.has(call.id) ? { ...call, status: fixed.get(call.id) } : call,
        ),
      })
      return [apply(left), apply(right)]
    }),
}

/**
 * #3072：运行错误文案字段 errorMessage 只由 system:error 写入（AgentSession 的
 * SessionState.errorMessage、内置 Web 的 session-store.errorMessages 横幅），历史里没有对应记录。
 * 只在一侧为空、另一侧有文案时补上；两侧文案不同照常失败。
 */
export const ERROR_TEXT_LIVE_ONLY: KnownDefect = {
  issue: "#3072 运行错误文案只在实时路径",
  reason: "errorMessage 只来自 system:error，历史路径与运行结束后才重连的客户端为空。",
  normalizePair: (actual, expected) =>
    pairField(actual, expected, "errorMessage", (left, right) =>
      fillKnownGap(
        left,
        right,
        (value) => value === null || value === undefined,
        (value) => typeof value === "string",
      ),
    ),
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted"])

/**
 * #3075：AgentSession 的 status 只由 chat:start / chat:end / session:updated 事件写入，进入会话时的
 * fetchSessionInfo 只取 replay_state 与 viewer_role，历史路径的 status 停在 null。只在一侧为 null、
 * 另一侧是终态（completed / failed / interrupted）时视为一致；两侧都有值时精确比较（completed ≠ failed）。
 */
export const SESSION_STATUS_NOT_FROM_HISTORY: KnownDefect = {
  issue: "#3075 AgentSession 历史路径缺会话状态",
  reason: "AgentSession 进入已结束的会话时 status 为 null，实时路径为 chat:end 的终态。",
  normalizePair: (actual, expected) =>
    pairField(actual, expected, "status", (left, right) =>
      fillKnownGap(
        left,
        right,
        (value) => value === null || value === undefined,
        (value) => TERMINAL_STATUSES.has(value as string),
      ),
    ),
}

/**
 * #3076：运行中断线、运行结束后才重连时，AgentSession 重新订阅拿到 is_running=false，
 * _applyRunningState 只把 isStreaming 置回 false，status 停在断线前的 running。只在一侧是
 * 「status=running 且不在流式」、另一侧是终态或 null（#3075 的缺失）时，running 一侧取另一侧的值；
 * 真正运行中的 running、以及两侧不同的终态照常比较。
 */
export const SESSION_STATUS_STALE_AFTER_RECONNECT: KnownDefect = {
  issue: "#3076 AgentSession 重连后会话状态停在 running",
  reason: "运行在断线期间结束，重连后 isStreaming=false 但 status 仍是 running。",
  normalizePair: (actual, expected) => {
    const left = asView(actual)
    const right = asView(expected)
    if (!left || !right) return [actual, expected]
    const stale = (view: ViewLike) => view.status === "running" && view.isStreaming === false
    const settled = (view: ViewLike) =>
      view.isStreaming === false &&
      (view.status === null || view.status === undefined || TERMINAL_STATUSES.has(view.status as string))
    if (stale(left) && settled(right)) return [{ ...left, status: right.status }, right]
    if (stale(right) && settled(left)) return [left, { ...right, status: left.status }]
    return [actual, expected]
  },
}

/** 最后一轮以终态（completed / failed / interrupted）结束的样本：AgentSession 历史路径的 status 为 null。 */
export function endsInTerminalStatus(sample: ConsistencySample): boolean {
  const last = sample.frames.filter((frame) => frame.event === "chat:end").at(-1)
  return last !== undefined && last.data.status !== "paused"
}

/** 运行在断线期间结束、结束后才重连的样本：AgentSession 重连后 status 停在 running。 */
export function reconnectsAfterRunEnded(sample: ConsistencySample): boolean {
  const gap = sample.paths.reconnect_gap
  if (!gap) return false
  const [dropAt, restoreAt] = gap
  const inGap = sample.frames.slice(dropAt, restoreAt)
  const startedBeforeGap = sample.frames
    .slice(0, dropAt)
    .reduce((running, frame) => (frame.event === "chat:start" ? true : frame.event === "chat:end" ? false : running), false)
  return startedBeforeGap && inGap.some((frame) => frame.event === "chat:end") && !inGap.some((frame) => frame.event === "chat:start")
}

/** 流式投影给模式切换标记分配的合成 id：mode_change:<序号>:<随机十六进制>。 */
const SYNTHETIC_MODE_MARKER_ID = /^mode_change:\d+:[0-9a-f]+$/

/**
 * #3077：流式投影给模式切换标记分配合成 id（ClientProjectionBuilder.onModeChange →
 * nextTurnId("mode_change")），历史用落盘条目 id。只在同一位置两侧都是模式切换标记、且至少一侧是
 * 合成 id 时，让两侧 id 一致（合成 id 本身随机，两条流式路径之间也不可能相同）；两侧都是落盘 id 时照常比较。
 * 覆盖 kind=mode_change 消息的 entry_id 与 planning_divider 渲染块的 persistentId。
 */
export const MODE_CHANGE_MARKER_ID: KnownDefect = {
  issue: "#3077 模式切换标记流式 id 与历史不同",
  reason: "模式切换标记流式为随机合成 id，历史为落盘条目 id。",
  normalizePair: (actual, expected) => {
    const unify = (left: unknown, right: unknown): [unknown, unknown] => {
      const leftSynthetic = typeof left === "string" && SYNTHETIC_MODE_MARKER_ID.test(left)
      const rightSynthetic = typeof right === "string" && SYNTHETIC_MODE_MARKER_ID.test(right)
      if (!leftSynthetic && !rightSynthetic) return [left, right]
      // 合成 id 一侧取另一侧的落盘 id；两侧都是合成 id 时取同一个占位。
      if (leftSynthetic && !rightSynthetic) return [right, right]
      if (rightSynthetic && !leftSynthetic) return [left, left]
      return ["(流式合成 id)", "(流式合成 id)"]
    }
    let [a, e] = pairMessages(actual, expected, (left, right) => {
      if (left.kind !== "mode_change" || right.kind !== "mode_change") return [left, right]
      const [leftId, rightId] = unify(left.entry_id, right.entry_id)
      return [{ ...left, entry_id: leftId }, { ...right, entry_id: rightId }]
    })
    ;[a, e] = pairField(a, e, "renderPlan", (left, right) => {
      if (!Array.isArray(left) || !Array.isArray(right)) return [left, right]
      const nextLeft = [...left]
      const nextRight = [...right]
      for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
        const leftBlock = left[index] as ViewLike
        const rightBlock = right[index] as ViewLike
        if (leftBlock.type !== "planning_divider" || rightBlock.type !== "planning_divider") continue
        const [leftId, rightId] = unify(leftBlock.persistentId, rightBlock.persistentId)
        nextLeft[index] = { ...leftBlock, persistentId: leftId }
        nextRight[index] = { ...rightBlock, persistentId: rightId }
      }
      return [nextLeft, nextRight]
    })
    return [a, e]
  },
}

/** 在「多出来的」一侧去掉与上一条同类标记内容相同的重复项，最多去掉多出的条数。 */
function dropExtraDuplicates<T>(
  longer: T[],
  shorterCount: number,
  isMarker: (item: T) => boolean,
  contentOf: (item: T) => string,
): T[] {
  let excess = longer.filter(isMarker).length - shorterCount
  if (excess <= 0) return longer
  let previous: string | null = null
  return longer.filter((item) => {
    if (!isMarker(item)) return true
    const content = contentOf(item)
    if (excess > 0 && content === previous) {
      excess -= 1
      return false
    }
    previous = content
    return true
  })
}

/**
 * #3078：运行中进入会话 / 重连时，REST 里已有模式切换标记，服务端又把这轮缓冲里的 mode:change 重发一遍，
 * 流式投影再生成一条，同一次切换显示成两条分隔线（本轮结束对账后恢复）。只在一侧模式切换标记比另一侧多时，
 * 从多的一侧去掉「与上一条标记内容相同」的重复项（最多去掉多出的条数）并重排渲染块序号；两侧条数相同照常比较。
 * 须登记在 MODE_CHANGE_MARKER_ID 之前（先对齐条数，再按位置对齐 id）。
 */
export const MODE_CHANGE_DUPLICATED_ON_JOIN: KnownDefect = {
  issue: "#3078 运行中进入会话时模式切换分隔线重复",
  reason: "REST 已有的模式切换标记与订阅回放重发的 mode:change 各生成一条，分隔线重复。",
  normalizePair: (actual, expected) => {
    const isModeMessage = (message: unknown) => (message as MessageLike).kind === "mode_change"
    const modeContent = (message: unknown) => JSON.stringify((message as MessageLike).content)
    let [a, e] = pairField(actual, expected, "messages", (left, right) => {
      const leftGroups = asView(left)
      const rightGroups = asView(right)
      if (!leftGroups || !rightGroups) return [left, right]
      const nextLeft: ViewLike = { ...leftGroups }
      const nextRight: ViewLike = { ...rightGroups }
      for (const loop of Object.keys(leftGroups)) {
        const leftList = (leftGroups[loop] as unknown[]) ?? []
        const rightList = (rightGroups[loop] as unknown[] | undefined) ?? []
        nextLeft[loop] = dropExtraDuplicates(leftList, rightList.filter(isModeMessage).length, isModeMessage, modeContent)
        nextRight[loop] = dropExtraDuplicates(rightList, leftList.filter(isModeMessage).length, isModeMessage, modeContent)
      }
      return [nextLeft, nextRight]
    })
    ;[a, e] = pairField(a, e, "renderPlan", (left, right) => {
      if (!Array.isArray(left) || !Array.isArray(right)) return [left, right]
      const isDivider = (block: unknown) => (block as ViewLike).type === "planning_divider"
      const dividerContent = (block: unknown) =>
        JSON.stringify(((block as ViewLike).messages as MessageLike[] | undefined)?.[0]?.content)
      const renumber = (blocks: unknown[]) =>
        blocks.map((block, globalIndex) => ({ ...(block as ViewLike), globalIndex }))
      return [
        renumber(dropExtraDuplicates(left, right.filter(isDivider).length, isDivider, dividerContent)),
        renumber(dropExtraDuplicates(right, left.filter(isDivider).length, isDivider, dividerContent)),
      ]
    })
    return [a, e]
  },
}
