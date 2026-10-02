import type { TopicAssetRef } from "../schemas/topic-assets"
import type { BladeClient } from "../blade-client"
import type { ChatEndPayload, ChatSendPayload, ChatStartPayload, SystemErrorPayload, TurnEventsPayload } from "../types/socket-events"
import { isRecord } from "../shared/type-guards"
import { LogCursor } from "../session/log-cursor"
import { acknowledgeTurnEvents, type RawEvent } from "../shared/projection"

export type JsonSchemaObject = Record<string, unknown>

export interface HeadlessRunOptions {
  schema?: JsonSchemaObject | null
  model?: string | null
  timeoutMs?: number
  /** Assets explicitly selected for this message in a topic-linked session. */
  topicAssetRefs?: TopicAssetRef[]
}

export interface HeadlessRunInSessionResult<T = unknown> {
  session_id: string
  chat_run_id: string | null
  result: T | string
}

export class HeadlessError extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = "HeadlessError"
  }
}

const SYSTEM_ERROR_CHAT_END_GRACE_MS = 1_000

export class HeadlessResource {
  private readonly subscriptions = new Map<string, Set<LogCursor>>()

  constructor(private client: BladeClient) {}

  async run<T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject }): Promise<T>
  async run(prompt: string, options?: HeadlessRunOptions): Promise<string>
  async run<T = unknown>(prompt: string, options: HeadlessRunOptions = {}): Promise<T | string> {
    const { session_id } = await this.client.sessions.createSessionWithRequest({
      intent: prompt,
      model: options.model ?? null,
    })
    return this.runTracked<T>(session_id, prompt, options, false) as Promise<T | string>
  }

  async runInSession<T = unknown>(
    sessionId: string,
    prompt: string,
    options: HeadlessRunOptions & { schema: JsonSchemaObject },
  ): Promise<T>
  async runInSession(sessionId: string, prompt: string, options?: HeadlessRunOptions): Promise<string>
  async runInSession<T = unknown>(
    sessionId: string,
    prompt: string,
    options: HeadlessRunOptions = {},
  ): Promise<T | string> {
    return this.runTracked<T>(sessionId, prompt, options, false) as Promise<T | string>
  }

  async runWithSession<T = unknown>(
    prompt: string,
    options: HeadlessRunOptions & { schema: JsonSchemaObject },
  ): Promise<HeadlessRunInSessionResult<T>>
  async runWithSession(prompt: string, options?: HeadlessRunOptions): Promise<HeadlessRunInSessionResult<string>>
  async runWithSession<T = unknown>(
    prompt: string,
    options: HeadlessRunOptions = {},
  ): Promise<HeadlessRunInSessionResult<T>> {
    const { session_id } = await this.client.sessions.createSessionWithRequest({
      intent: prompt,
      model: options.model ?? null,
    })
    return this.runTracked<T>(session_id, prompt, options, true) as Promise<HeadlessRunInSessionResult<T>>
  }

  private async runTracked<T = unknown>(
    sessionId: string,
    prompt: string,
    options: HeadlessRunOptions,
    returnEnvelope: boolean,
  ): Promise<T | string | HeadlessRunInSessionResult<T>> {
    if ((options.topicAssetRefs?.length ?? 0) > 20) throw new HeadlessError("每条消息最多引用 20 个主题资产")
    const timeoutMs = options.timeoutMs ?? 300_000
    const session_id = sessionId
    const socket = this.client.socket()
    await ensureSocketConnected(socket, timeoutMs, { session_id })
    const cursor = new LogCursor()
    const subscriptions = this.subscriptions.get(session_id) ?? new Set<LogCursor>()
    subscriptions.add(cursor)
    this.subscriptions.set(session_id, subscriptions)

    return new Promise<T | string | HeadlessRunInSessionResult<T>>((resolve, reject) => {
      let settled = false
      let stopRequested = false
      let stopSent = false
      let started = false
      let chatRunId: string | null = null
      let systemErrorTimeout: ReturnType<typeof setTimeout> | null = null
      // Durable catch-up may arrive before chat:send's ACK. Only its server
      // assigned run ID decides which buffered lifecycle belongs to this call.
      const beforeAck = new Map<string, RawEvent[]>()
      const timeout = setTimeout(() => {
        fail(new HeadlessError(`headless run timed out after ${timeoutMs}ms`, { session_id, chat_run_id: chatRunId }))
      }, timeoutMs)

      const stopOwnedRun = () => {
        if (!stopRequested || stopSent || chatRunId === null) return
        stopSent = true
        socket.emit("chat:stop", { session_id, chat_run_id: chatRunId }, () => undefined)
      }
      const cleanup = (sendStop: boolean) => {
        clearTimeout(timeout)
        if (systemErrorTimeout) clearTimeout(systemErrorTimeout)
        systemErrorTimeout = null
        socket.off("chat:start", onChatStart)
        socket.off("chat:end", onChatEnd)
        socket.off("system:error", onSystemError)
        socket.off("turn:events", onTurnEvents)
        socket.off("connect", subscribe)
        beforeAck.clear()
        stopRequested = sendStop
        stopOwnedRun()
        subscriptions.delete(cursor)
        if (subscriptions.size === 0) {
          this.subscriptions.delete(session_id)
          socket.emit("session:unsubscribe", { session_id })
        }
      }

      const finish = (value: T | string) => {
        if (settled) return
        settled = true
        cleanup(false)
        resolve(returnEnvelope ? { session_id, chat_run_id: chatRunId, result: value } : value)
      }
      const rejectRun = (error: unknown, sendStop = false) => {
        if (settled) return
        settled = true
        cleanup(sendStop)
        reject(error)
      }
      const fail = (error: unknown) => rejectRun(error, true)

      const accept = (event: RawEvent) => {
        if (settled) return
        const payload = event.payload
        if (event.type === "chat:start") {
          started = true
          return
        }
        if (event.type === "system:error") {
          const error = new HeadlessError(String(payload.message || "headless run failed"), {
            session_id, chat_run_id: chatRunId, event: payload,
          })
          if (!started) {
            rejectRun(error)
          } else {
            if (systemErrorTimeout) clearTimeout(systemErrorTimeout)
            systemErrorTimeout = setTimeout(() => fail(error), SYSTEM_ERROR_CHAT_END_GRACE_MS)
          }
          return
        }
        if (event.type !== "chat:end") return
        if (payload.status !== "completed") {
          rejectRun(new HeadlessError(errorMessageFromResult(payload.result) ?? `headless run ${String(payload.status || "failed")}`, {
            session_id, chat_run_id: chatRunId, event: payload,
          }))
          return
        }
        try {
          finish(normalizeResult<T>(payload.result, Boolean(options.schema)))
        } catch (error) {
          rejectRun(error)
        }
      }
      const observe = (type: string, payload: Record<string, unknown>) => {
        if (settled || (payload.session_id && payload.session_id !== session_id)) return
        const runId = payload.chat_run_id
        const event = { type, payload }
        if (typeof runId !== "string" || !runId) {
          // Pre-run validation has no run ID. Keep its first scoped error in
          // the existing ACK buffer; only an empty ACK may consume this entry.
          if (!runId && chatRunId === null && type === "system:error"
            && payload.session_id === session_id && !beforeAck.has("")) {
            beforeAck.set("", [event])
          }
          return
        }
        if (chatRunId === null) {
          const pending = beforeAck.get(runId) ?? []
          pending.push(event)
          beforeAck.set(runId, pending)
        } else if (runId === chatRunId) {
          accept(event)
        }
      }
      function onChatStart(payload: ChatStartPayload) { observe("chat:start", payload) }
      function onChatEnd(payload: ChatEndPayload) { observe("chat:end", payload) }
      function onSystemError(payload: SystemErrorPayload) { observe("system:error", payload) }
      function onTurnEvents(data: TurnEventsPayload, acknowledge?: () => void) {
        acknowledgeTurnEvents(acknowledge)
        if (data.session_id !== session_id) return
        for (const event of cursor.consume(data.events.map((event) => ({
          ...event, log_seq: event.log_seq ?? undefined,
          step_log_seq: event.step_log_seq ?? undefined, delta_seq: event.delta_seq ?? undefined,
        }))).events) {
          if (["chat:start", "chat:end", "system:error"].includes(event.type)) observe(event.type, event.payload)
        }
      }
      function subscribe() {
        if (settled) return
        // Socket.IO has one subscription per session. The oldest active
        // observer owns catch-up; each call independently deduplicates it.
        const after = Math.min(...[...subscriptions].map((item) => item.subscription().after_log_seq ?? 0))
        socket.emit("session:subscribe", {
          session_id, event_format: "raw", ...(after > 0 ? { after_log_seq: after } : {}),
        })
      }

      socket.on("chat:start", onChatStart)
      socket.on("chat:end", onChatEnd)
      socket.on("system:error", onSystemError)
      socket.on("turn:events", onTurnEvents)
      socket.on("connect", subscribe)
      subscribe()
      socket.emit(
        "chat:send",
        {
          session_id,
          message: prompt as unknown as ChatSendPayload["message"],
          headless: true,
          output_schema: options.schema ?? null,
          model: options.model ?? null,
          topic_asset_refs: options.topicAssetRefs as ChatSendPayload["topic_asset_refs"],
        },
        (response) => {
          if (response?.status !== "accepted") {
            const validationError = beforeAck.get("")?.[0]
            if ((response == null || (isRecord(response) && Object.keys(response).length === 0)) && validationError) {
              accept(validationError)
              return
            }
            rejectRun(new HeadlessError(response?.message ?? "headless run was not accepted", response))
            return
          }
          if (typeof response.chat_run_id !== "string" || !response.chat_run_id) {
            rejectRun(new HeadlessError("headless run acknowledgement has no run ID", response))
            return
          }
          chatRunId = response.chat_run_id
          // A cancellation/timeout can win before the ACK. Never fall back to
          // a session-wide stop: the late ACK identifies exactly our run.
          if (settled) {
            stopOwnedRun()
            return
          }
          const pending = beforeAck.get(chatRunId) ?? []
          beforeAck.clear()
          for (const event of pending) accept(event)
        },
      )
    })
  }
}

function normalizeResult<T>(result: unknown, hasSchema: boolean): T | string {
  if (!isRecord(result)) {
    throw new HeadlessError("headless run finished without a result", result)
  }
  const errMsg = typeof result.err_msg === "string" ? result.err_msg : ""
  if (errMsg) {
    throw new HeadlessError(errMsg, result)
  }
  if (!hasSchema) {
    const text = result.result
    return typeof text === "string" ? text : String(text ?? "")
  }
  const { err_msg: _errMsg, ...businessResult } = result
  return businessResult as T
}

function errorMessageFromResult(result: unknown): string | null {
  if (isRecord(result) && typeof result.err_msg === "string" && result.err_msg) {
    return result.err_msg
  }
  return null
}

function ensureSocketConnected(
  socket: ReturnType<BladeClient["socket"]>,
  timeoutMs: number,
  detail: Record<string, unknown>,
): Promise<void> {
  if (socket.connected) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => {
      finish(() => reject(new HeadlessError(`socket connection timed out after ${timeoutMs}ms`, detail)))
    }, timeoutMs)
    const onConnect = () => finish(resolve)
    const onConnectError = (error: unknown) => {
      finish(() => reject(new HeadlessError("socket connection failed", { ...detail, event: error })))
    }
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.off("connect", onConnect)
      socket.off("connect_error", onConnectError)
      callback()
    }
    socket.on("connect", onConnect)
    socket.on("connect_error", onConnectError)
    socket.connect()
  })
}
