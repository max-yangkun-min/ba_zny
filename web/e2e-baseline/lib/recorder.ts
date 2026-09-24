import type { Page, Request, WebSocket } from "@playwright/test"
// @ts-expect-error 纯 JS 模块，与 scripts/ 共用
import { classifyRequest, groupRequests } from "./report.mjs"

interface RequestRecord {
  method: string
  url: string
  resourceType: string
  status: number | null
  bytes: number | null
  startMs: number
  endMs: number | null
  failed: string | null
  pending: boolean
}

export interface SocketFrame {
  atMs: number
  direction: "received" | "sent"
  event: string
  payload: unknown
  bytes: number
}

/** 一次空闲等待到达上限时仍未结束的请求（方法 + 路径模板）。 */
export interface IdleTimeout {
  atMs: number
  requests: string[]
}

export interface IdleResult {
  idle: boolean
  /** 未静默时，仍在途的请求（方法 + 路径模板，按出现次数去重排序）。 */
  pending: string[]
}

interface EventStat {
  count: number
  bytes: number
}

/**
 * 解析一帧 socket.io（engine.io v4 over WebSocket）文本帧。
 * `42["event",payload]`、`42/ns,["event",payload]`、`4217["event",...]`（带 ack id）
 * 解析成事件；心跳（2/3）、连接包（40）等返回控制包名。
 */
export function parseSocketFrame(text: string): { event: string; payload: unknown } {
  if (text === "2") return { event: "[ping]", payload: null }
  if (text === "3") return { event: "[pong]", payload: null }
  if (!text.startsWith("4")) return { event: `[engine ${text[0] ?? "?"}]`, payload: null }
  const type = text[1]
  if (type !== "2" && type !== "3") return { event: `[socket ${type ?? "?"}]`, payload: null }
  let rest = text.slice(2)
  if (rest.startsWith("/")) {
    const comma = rest.indexOf(",")
    rest = comma >= 0 ? rest.slice(comma + 1) : ""
  }
  rest = rest.replace(/^\d+/, "")
  try {
    const data = JSON.parse(rest) as unknown[]
    if (type === "3") return { event: "[ack]", payload: data }
    return { event: String(data[0]), payload: data.length > 2 ? data.slice(1) : data[1] }
  } catch {
    return { event: "[unparsed]", payload: null }
  }
}

function isLongLived(url: string, resourceType: string): boolean {
  return url.includes("/socket.io/") || resourceType === "eventsource" || resourceType === "websocket"
}

/**
 * 在一个页面上记录 HTTP 请求与 WebSocket 帧。只记录 `start()` 之后发起的请求。
 * 必须在 `page.goto` 之前构造，才能抓到第一条 WebSocket。
 */
export class RequestRecorder {
  private records: RequestRecord[] = []
  private pendingSizes: Promise<void>[] = []
  /** 在途的普通请求（不含 socket.io、EventSource、WebSocket 这类长连接）。 */
  private inflight = new Set<Request>()
  private t0 = 0
  private recording = false
  private capturingFrames = false
  private lastActivity = Date.now()
  private marks: { name: string; atMs: number }[] = []
  private idleTimeouts: IdleTimeout[] = []
  readonly frames: SocketFrame[] = []
  private ws = {
    connections: 0,
    framesReceived: 0,
    framesSent: 0,
    bytesReceived: 0,
    bytesSent: 0,
    events: {} as Record<string, EventStat>,
    sentEvents: {} as Record<string, EventStat>,
  }

  constructor(
    private readonly page: Page,
    private readonly baseOrigin: string,
    private readonly options: { keepFrames?: boolean } = {},
  ) {
    page.on("request", (request) => this.onRequest(request))
    page.on("requestfinished", (request) => this.onFinished(request))
    page.on("requestfailed", (request) => this.onFailed(request))
    page.on("websocket", (ws) => this.onWebSocket(ws))
  }

  start() {
    this.records = []
    this.pendingSizes = []
    this.marks = []
    this.idleTimeouts = []
    this.frames.length = 0
    this.ws = {
      connections: 0,
      framesReceived: 0,
      framesSent: 0,
      bytesReceived: 0,
      bytesSent: 0,
      events: {},
      sentEvents: {},
    }
    this.t0 = Date.now()
    this.lastActivity = this.t0
    this.recording = true
    this.capturingFrames = Boolean(this.options.keepFrames)
  }

  now() {
    return Date.now() - this.t0
  }

  mark(name: string) {
    this.marks.push({ name, atMs: this.now() })
  }

  private recordFor = new WeakMap<Request, RequestRecord>()

  private onRequest(request: Request) {
    const url = request.url()
    if (url.startsWith("data:") || url.startsWith("blob:")) return
    if (!isLongLived(url, request.resourceType())) {
      this.inflight.add(request)
      this.lastActivity = Date.now()
    }
    if (!this.recording) return
    const record: RequestRecord = {
      method: request.method(),
      url,
      resourceType: request.resourceType(),
      status: null,
      bytes: null,
      startMs: this.now(),
      endMs: null,
      failed: null,
      pending: true,
    }
    this.records.push(record)
    this.recordFor.set(request, record)
  }

  private onFinished(request: Request) {
    this.settleRequest(request)
    const record = this.recordFor.get(request)
    if (!record) return
    record.endMs = this.now()
    record.pending = false
    this.pendingSizes.push(
      (async () => {
        const response = await request.response().catch(() => null)
        record.status = response?.status() ?? null
        const sizes = await request.sizes().catch(() => null)
        record.bytes = sizes?.responseBodySize ?? null
      })(),
    )
  }

  private onFailed(request: Request) {
    this.settleRequest(request)
    const record = this.recordFor.get(request)
    if (!record) return
    record.endMs = this.now()
    record.pending = false
    record.failed = request.failure()?.errorText ?? "failed"
  }

  /** 普通请求结束（完成或失败）：移出在途集合，并从这一刻重新计算静默时长。 */
  private settleRequest(request: Request) {
    if (this.inflight.delete(request)) this.lastActivity = Date.now()
  }

  private describe(request: Request): string {
    return classifyRequest({
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      baseOrigin: this.baseOrigin,
    }).key
  }

  private onWebSocket(ws: WebSocket) {
    if (this.recording) this.ws.connections += 1
    ws.on("framereceived", ({ payload }) => this.onFrame("received", payload))
    ws.on("framesent", ({ payload }) => this.onFrame("sent", payload))
  }

  private onFrame(direction: "received" | "sent", payload: string | Buffer) {
    if (!this.recording && !this.capturingFrames) return
    const text = typeof payload === "string" ? payload : payload.toString("utf8")
    const bytes = Buffer.byteLength(text)
    const parsed = parseSocketFrame(text)
    if (this.capturingFrames) {
      this.frames.push({ atMs: this.now(), direction, event: parsed.event, payload: parsed.payload, bytes })
    }
    if (!this.recording) return
    const bucket = direction === "received" ? this.ws.events : this.ws.sentEvents
    const stat = bucket[parsed.event] ?? { count: 0, bytes: 0 }
    bucket[parsed.event] = stat
    stat.count += 1
    stat.bytes += bytes
    if (direction === "received") {
      this.ws.framesReceived += 1
      this.ws.bytesReceived += bytes
    } else {
      this.ws.framesSent += 1
      this.ws.bytesSent += bytes
    }
  }

  /** 停止保留原始帧（`keepFrames` 时从 `start()` 起一直保留，跨过 `stop()`，供录样本用）。 */
  stopFrames() {
    this.capturingFrames = false
  }

  /**
   * 等到网络静默：所有普通请求都已结束（完成或失败），且最后一个结束之后又安静了 `quietMs`。
   * 只排除 socket.io、EventSource、WebSocket 这类长连接；其余请求不管挂多久都算忙，
   * 直到结束或整体等待达到 `maxMs`。
   *
   * 达到 `maxMs` 时返回 `idle: false` 和仍在途的请求；录制中还会记进报告的 `idleTimeouts`，
   * 不静默丢掉——这时的请求统计和截图都可能缺了一部分响应。
   */
  async waitForIdle(quietMs: number, maxMs: number): Promise<IdleResult> {
    const deadline = Date.now() + maxMs
    while (Date.now() < deadline) {
      if (this.inflight.size === 0 && Date.now() - this.lastActivity >= quietMs) {
        return { idle: true, pending: [] }
      }
      await this.page.waitForTimeout(100)
    }
    const pending = [...new Set([...this.inflight].map((request) => this.describe(request)))].sort()
    if (this.recording && pending.length) {
      this.idleTimeouts.push({ atMs: this.now(), requests: pending })
    }
    return { idle: false, pending }
  }

  async stop(meta: { title: string; description?: string }) {
    this.recording = false
    const durationMs = this.now()
    await Promise.all(this.pendingSizes)
    const { totals, groups } = groupRequests(this.records, this.baseOrigin)
    const unfinished = [
      ...new Set(
        this.records
          .filter((record) => record.pending && !isLongLived(record.url, record.resourceType))
          .map((record) => classifyRequest({ ...record, baseOrigin: this.baseOrigin }).key),
      ),
    ].sort()
    return {
      title: meta.title,
      description: meta.description,
      durationMs,
      totals,
      groups,
      websocket: this.ws,
      marks: this.marks,
      idleTimeouts: this.idleTimeouts,
      unfinished,
    }
  }
}
