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
  refs?: import("../schemas/plugin-refs").PluginRef[]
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
// The owner proxy allows 30s per call; use the existing SDK stop ACK budget.
const CLEANUP_ACK_TIMEOUT_MS = 35_000

type AckOutcome<T = unknown> = { status: "received"; ack: T }
  | { status: "unconfirmed"; reason: "ack_timeout" | "disconnected" | "emit_failed"; error?: unknown }

type StopDelivery = {
  status: "confirmed" | "unconfirmed"
  phase: "send_ack" | "stop_ack"
  chat_run_id: string | null
  reason?: string
  late?: boolean
  ack?: unknown
  error?: unknown
}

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
    if ((options.refs?.length ?? 0) > 20) throw new HeadlessError("每条消息最多选择 20 个插件条目")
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
      let cleanupPromise: Promise<void> | undefined
      let stopAttempt: Promise<StopDelivery> | undefined
      let handleLateAck: ((response: unknown) => void) | undefined
      let acknowledgeSend: (response: unknown) => void = () => undefined
      const sendAck = new Promise<unknown>((resolveAck) => { acknowledgeSend = resolveAck })
      let started = false
      let chatRunId: string | null = null
      let systemErrorTimeout: ReturnType<typeof setTimeout> | null = null
      // Durable catch-up may arrive before chat:send's ACK. Only its server
      // assigned run ID decides which buffered lifecycle belongs to this call.
      const beforeAck = new Map<string, RawEvent[]>()
      const timeout = setTimeout(() => {
        fail(new HeadlessError(`headless run timed out after ${timeoutMs}ms`, { session_id, chat_run_id: chatRunId }))
      }, timeoutMs)

      const stopOwnedRun = (runId: string, deadline: number): Promise<StopDelivery> => {
        stopAttempt ??= (async (): Promise<StopDelivery> => {
          const stopped = await waitForCleanupAck(socket, deadline, (ack) => {
            socket.emit("chat:stop", { session_id, chat_run_id: runId }, ack)
          })
          if (stopped.status !== "received") return { ...stopped, phase: "stop_ack", chat_run_id: runId }
          const ack = stopped.ack
          // Native ACKs omit the run ID. An explicit different ID is not ours.
          const confirmed = isRecord(ack)
            && ack.ok !== false
            && (!Object.hasOwn(ack, "chat_run_id") || ack.chat_run_id === runId)
            && typeof ack.status === "string"
            && ["stopping", "stopped", "idle", "done", "interrupted"].includes(ack.status)
          return {
            status: confirmed ? "confirmed" : "unconfirmed", phase: "stop_ack", chat_run_id: runId,
            ...(confirmed ? {} : { reason: "invalid_stop_ack" }), ack,
          }
        })().finally(releaseSubscription).catch((error): StopDelivery => ({
          status: "unconfirmed", phase: "stop_ack", chat_run_id: runId, reason: "cleanup_failed", error,
        }))
        return stopAttempt
      }
      const cancelRun = async (deadline: number): Promise<StopDelivery> => {
        if (chatRunId === null) {
          // Send-ACK waiting and stop delivery share one cleanup deadline.
          // Keep the subscription so the owner proxy can finish both calls.
          const sent = await waitForCleanupAck(socket, deadline, (ack) => { void sendAck.then(ack) })
          if (sent.status !== "received") return { ...sent, phase: "send_ack", chat_run_id: null }
          const runId = acceptedRunId(sent.ack)
          if (runId === null) {
            return { status: "unconfirmed", phase: "send_ack", chat_run_id: null, reason: "no_accepted_run", ack: sent.ack }
          }
          chatRunId = runId
        }
        const attempt = stopOwnedRun(chatRunId, deadline)
        const stopped = await waitForCleanupAck<StopDelivery>(socket, deadline, (ack) => { void attempt.then(ack) })
        return stopped.status === "received" ? stopped.ack : { ...stopped, phase: "stop_ack", chat_run_id: chatRunId }
      }
      const releaseSubscription = () => {
        const current = this.subscriptions.get(session_id)
        current?.delete(cursor)
        if (current?.size === 0) {
          this.subscriptions.delete(session_id)
          // Unsubscribe destroys the owner proxy, including pending calls.
          // A positive stop ACK confirms delivery, not durable termination.
          socket.emit("session:unsubscribe", { session_id })
        }
      }
      const reportDelivery = (error: unknown, delivery: StopDelivery) => {
        // Keep the original error identity, message, and existing detail.
        let detailUpdated = true
        try {
          if (error instanceof HeadlessError && isRecord(error.detail)) error.detail.stop_delivery = delivery
        } catch {
          // A caller may freeze the detail after receiving the initial error.
          detailUpdated = false
        }
        if (delivery.status !== "confirmed" || !detailUpdated) {
          console.warn(delivery.status !== "confirmed"
            ? "[agent-client] headless stop delivery unconfirmed; the run may still be active"
            : "[agent-client] late headless stop delivery confirmed; error detail is read-only", { session_id, ...delivery })
        }
      }
      const cleanup = (error?: unknown): Promise<void> => {
        // One operation owns stop delivery and final subscription release.
        // Never retry StopRun: every invocation allocates a new command UUID.
        cleanupPromise ??= (async () => {
          clearTimeout(timeout)
          if (systemErrorTimeout) clearTimeout(systemErrorTimeout)
          systemErrorTimeout = null
          socket.off("chat:start", onChatStart)
          socket.off("chat:end", onChatEnd)
          socket.off("system:error", onSystemError)
          socket.off("turn:events", onTurnEvents)
          socket.off("connect", subscribe)
          beforeAck.clear()
          if (error !== undefined) {
            const deadline = Date.now() + CLEANUP_ACK_TIMEOUT_MS
            // Take ticket ownership in the ACK callback, before a same-turn
            // peer completion can release the owner route. The stop operation
            // exclusively releases this lease, including at the deadline.
            handleLateAck = (ack) => {
              const runId = acceptedRunId(ack)
              if (runId === null || !socket.connected || stopAttempt) return
              const late = Date.now() >= deadline
              const current = this.subscriptions.get(session_id) ?? new Set<LogCursor>()
              current.add(cursor)
              this.subscriptions.set(session_id, current)
              void stopOwnedRun(runId, late ? Date.now() + CLEANUP_ACK_TIMEOUT_MS : deadline).then((delivery) => {
                if (late) reportDelivery(error, { ...delivery, late: true })
              }).catch((error) => {
                console.warn("[agent-client] late headless stop cleanup failed", { session_id, chat_run_id: runId, error })
              })
            }
            reportDelivery(error, await cancelRun(deadline))
          }
          // A pending late attempt owns its lease even after caller timeout.
          if (!stopAttempt) releaseSubscription()
        })()
        return cleanupPromise
      }

      const finish = (value: T | string) => {
        if (settled) return
        settled = true
        void cleanup().then(() => resolve(returnEnvelope ? { session_id, chat_run_id: chatRunId, result: value } : value), reject)
      }
      const rejectRun = (error: unknown, sendStop = false) => {
        if (settled) return
        settled = true
        void cleanup(sendStop ? error : undefined).then(() => reject(error), () => reject(error))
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
          refs: options.refs as ChatSendPayload["refs"],
          topic_asset_refs: options.topicAssetRefs as ChatSendPayload["topic_asset_refs"],
        },
        (response) => {
          acknowledgeSend(response)
          // Take late-ticket ownership before another decoded event can run.
          if (settled) {
            handleLateAck?.(response)
            return
          }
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

function acceptedRunId(ack: unknown): string | null {
  return isRecord(ack) && ack.status === "accepted" && typeof ack.chat_run_id === "string" && ack.chat_run_id
    ? ack.chat_run_id : null
}

/** Wait only while connected: never queue a stop for an unrelated reconnect. */
function waitForCleanupAck<T = unknown>(
  socket: ReturnType<BladeClient["socket"]>,
  deadline: number,
  request: (acknowledge: (response: T) => void) => void,
): Promise<AckOutcome<T>> {
  if (!socket.connected) return Promise.resolve({ status: "unconfirmed", reason: "disconnected" })
  if (Date.now() >= deadline) return Promise.resolve({ status: "unconfirmed", reason: "ack_timeout" })
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish({ status: "unconfirmed", reason: "ack_timeout" }), Math.max(0, deadline - Date.now()))
    let finished = false
    const finish = (outcome: AckOutcome<T>) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.off("disconnect", onDisconnect)
      resolve(outcome)
    }
    const onDisconnect = () => finish({ status: "unconfirmed", reason: "disconnected" })
    socket.on("disconnect", onDisconnect)
    try {
      request((ack) => finish({ status: "received", ack }))
    } catch (error) {
      finish({ status: "unconfirmed", reason: "emit_failed", error })
    }
  })
}
