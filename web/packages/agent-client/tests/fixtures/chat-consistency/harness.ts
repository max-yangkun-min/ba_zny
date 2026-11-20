import { readdirSync, readFileSync } from "node:fs"
import { expect } from "vitest"
import type { ChatMessage } from "../../../src/schemas/message"
import type { TurnProjection } from "../../../src/schemas/projection"

export const SAMPLE_FORMAT = "blade-chat-consistency/v1"


export interface SocketFrame {
  event: string
  data: Record<string, unknown>
}

export interface TurnsPageResponse {
  turns: TurnProjection[]
  next_before: string | null
  current_mode: "planning" | "executing"
}

export interface HistorySnapshot {
  from_frames: number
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
    entries?: unknown[]
    snapshots: HistorySnapshot[]
    page_size?: number
  }
  paths: {
    replay_join_at?: number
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

export function loadSamples(): ConsistencySample[] {
  return [...readSamplesFrom(SAMPLES_DIR), ...readSamplesFrom(RECORDED_DIR)]
}

export function cloneSample(sample: ConsistencySample): ConsistencySample {
  return structuredClone(sample)
}

let runCounter = 0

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


type Handler = (...args: unknown[]) => void
type AckCallback = (error: Error | null, response?: Record<string, unknown>) => void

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

const DEFAULT_PAGE_SIZE = 40

export interface FetchTurnsQuery {
  before?: string
  fromEntryId?: string
}

export class FakeServer {
  readonly socket: FakeSocket
  cursor = 0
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

  dropConnection(): void {
    if (!this.socket.connected) return
    this.socket.connected = false
    this.socket.fire("disconnect", "transport close")
  }

  restoreConnection(): void {
    if (this.socket.connected) return
    this.socket.connected = true
    this.socket.fire("connect")
  }

  isRunning(): boolean {
    return this.sessionStatus() === "running"
  }

  sessionStatus(): string {
    let status = "created"
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      const events = frame.event === "turn:events"
        ? rawFrameEvents(frame).flatMap((event) => event.type === "log:record" ? event.payload.events as FrameEvent[] : [event])
        : [{ type: frame.event, payload: frame.data }]
      for (const { type, payload } of events) {
        if (type === "chat:start") status = "running"
        if (type === "chat:end") status = payload.status === "paused" ? "waiting_for_input" : String(payload.status ?? "completed")
      }
    }
    return status
  }

  replayBuffer(): FrameEvent[] {
    let buffer: FrameEvent[] = []
    for (const frame of this.sample.frames.slice(0, this.cursor)) {
      for (const event of rawFrameEvents(frame)) {
        if (event.type === "chat:end") buffer = []
        else buffer.push(event)
      }
    }
    const durableTurnIds = new Set(buffer.flatMap((event) => event.type === "log:record"
      ? (event.payload.events as FrameEvent[]).flatMap((child) => child.type === "turn:snapshot"
        ? [(child.payload.turn as TurnProjection).turn_id] : [])
      : []))
    const active = new Map<string, unknown>()
    return structuredClone(buffer.filter(({ type, payload }) => {
      const loop = String(payload.loop_name ?? "root")
      if (type === "loop:turn") active.set(loop, payload.turn_id)
      return !(type === "loop:turn" || type.startsWith("llm:") || type.startsWith("tool:result:")) ||
        !durableTurnIds.has(String(active.get(loop)))
    }))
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

export async function settle(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}


export type PathName =
  | "live"
  | "history"
  | "reconnect"
  | "replay"
  | "stream-only"

export const CONVERGED_PATHS: PathName[] = ["live", "history", "reconnect", "replay"]

export interface RuntimeAdapter<S> {
  open(server: FakeServer): void | Promise<void>
  snapshot(): S
  loadOlder(): Promise<string | null>
  dispose(): void
}

export interface PathOptions {
  stopAt?: number
  olderCursors?: string[]
}

const MAX_OLDER_PAGES = 20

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

export function withoutPaging(sample: ConsistencySample): ConsistencySample {
  const copy = cloneSample(sample)
  copy.history = { ...copy.history, page_size: undefined }
  return copy
}

export function expectedOlderCursors(turnIds: readonly string[], pageSize: number): string[] {
  const cursors: string[] = []
  for (let start = turnIds.length - pageSize; start > 0; start -= pageSize) {
    cursors.push(turnIds[start])
  }
  return cursors
}

export function lastRunCheckpoint(sample: ConsistencySample): number {
  for (let index = sample.frames.length - 1; index >= 0; index -= 1) {
    const frame = sample.frames[index]
    if (frame.event !== "turn:events") continue
    const events = (frame.data.events as Array<{ type?: string }> | undefined) ?? []
    if (events.some((event) => event.type === "chat:end")) return index + 1
  }
  return sample.frames.length
}


const UNSTABLE_KEYS = new Set([
  "timestamp",
  "duration_ms",
  "render_id",
  "started_at",
  "first_token_ms",
  "stream_duration_ms",
  "first_token_delivery_ms",
])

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

export const SESSION_STATE_EXCLUDED = {
  activeBranchTip: "批准前从会话详情读取的分支位置，历史分页和普通记录不携带该字段。",
  preparationError: "执行准备状态，来自独立 chat:preparation 事件而非聊天投影；原请求/运行身份与清除语义由 hub-host-features.test.ts 验证。",
  lastRun: "BA 执行结果回执，独立于聊天投影；这些历史帧样本不含完整执行记录，实时与持久化补发一致性由 queue.test.ts 验证。",
  sessionId: "会话标识：每次运行都换新 id（withFreshSessionId），不是会话内容。",
  turns: "原始投影列表：带投影序号 sequence 与流式合成的标记 id，用户看到的内容由 messages（它的物化结果）比对。",
  connection: "Socket 连接状态：同一 client 下所有会话共享，断线路径本来就经历过不同的连接状态，不是会话语义。",
  historyRevision: "历史窗口提交次数：进入会话的时机不同，对账次数天然不同；只作界面刷新信号，不是会话内容。",
  timelineRevision: "timeline 被外部改写的次数：同上，是导航目录的作废信号，不是会话内容。",
  compactionPending: "本端发起的手动整理的在途标记：只存在于发起整理的那个客户端，服务端事件里没有，不是会话内容。",
} as const

export const SEMANTIC_FIELDS = [
  "messages",
  "isStreaming",
  "status",
  "mode",
  "errorMessage",
  "askAnswers",
  "agentLoops",
  "activeCompaction",
  "activePlan",
  "replay",
  "queue",
  "workflowRuns",
  "viewerRole",
  "nextBefore",
  "loadingOlder",
] as const

export type SemanticField = (typeof SEMANTIC_FIELDS)[number]
export type SemanticView = Record<Exclude<SemanticField, "activePlan">, unknown> & { activePlan?: unknown }

export function semanticView(snapshot: SemanticView): SemanticView {
  const view = {} as SemanticView
  for (const field of SEMANTIC_FIELDS) view[field] = snapshot[field]
  return view
}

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


type FrameEvent = { type: string; payload: Record<string, unknown>; log_seq?: number }

function rawFrameEvents(frame: SocketFrame): FrameEvent[] {
  return frame.event === "turn:events" ? (frame.data.events as FrameEvent[] ?? []) : []
}

export function dropRawEvent(sample: ConsistencySample, predicate: (event: FrameEvent) => boolean): ConsistencySample {
  const copy = cloneSample(sample)
  for (const frame of copy.frames) {
    const events = rawFrameEvents(frame)
    for (const candidates of [events, ...events
      .filter(({ type }) => type === "log:record")
      .map(({ payload }) => payload.events as FrameEvent[])]) {
      const index = candidates.findIndex(predicate)
      if (index >= 0) {
        candidates.splice(index, 1)
        return copy
      }
    }
  }
  throw new Error(`${sample.name}: 没有匹配的原始事件可以丢`)
}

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


export interface KnownDefect {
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
