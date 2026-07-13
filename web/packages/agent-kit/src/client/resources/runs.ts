import type { BladeClient } from "../blade-client"
import type {
  ChatEndPayload,
  ChatSendPayload,
  ChatStartPayload,
  PatchEnvelopePayload,
  SystemErrorPayload,
  TurnProjectionPayload,
} from "../types/socket-events"
import type { RunOptions, RunResult, RunTrace } from "../types/sdk-profile"

const SYSTEM_ERROR_CHAT_END_GRACE_MS = 1_000

export class RunsResource {
  constructor(private client: BladeClient) {}

  async run(sessionId: string, message: string, options: RunOptions = {}): Promise<RunResult> {
    const timeoutMs = options.timeoutMs ?? 300_000
    const socket = this.client.socket()
    await ensureSocketConnected(socket, timeoutMs, { session_id: sessionId })

    return new Promise<RunResult>((resolve, reject) => {
      const events: unknown[] = []
      let settled = false
      let stopSent = false
      let started = false
      let chatRunId: string | undefined
      let systemErrorTimeout: ReturnType<typeof setTimeout> | null = null
      const timeout = setTimeout(() => {
        fail(new Error(`run timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const cleanup = (sendStop: boolean) => {
        clearTimeout(timeout)
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
          systemErrorTimeout = null
        }
        socket.off("chat:start", onChatStart)
        socket.off("turn:start", onTurnStart)
        socket.off("turn:patch", onTurnPatch)
        socket.off("turn:end", onTurnEnd)
        socket.off("chat:end", onChatEnd)
        socket.off("system:error", onSystemError)
        if (sendStop && !stopSent) {
          stopSent = true
          socket.emit("chat:stop", { session_id: sessionId }, () => undefined)
        }
        socket.emit("session:unsubscribe", { session_id: sessionId })
      }

      const finish = (payload: ChatEndPayload) => {
        if (settled) return
        settled = true
        cleanup(false)
        const payloadChatRunId =
          typeof payload.chat_run_id === "string" ? payload.chat_run_id : undefined
        resolve({
          sessionId,
          chatRunId: chatRunId ?? payloadChatRunId,
          result: payload.result,
          events,
        })
      }

      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup(true)
        reject(error)
      }

      const failWithoutStop = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup(false)
        reject(error)
      }

      function onChatStart(payload: ChatStartPayload) {
        if (!isSessionEvent(payload, sessionId)) return
        started = true
        events.push({ type: "chat:start", payload })
      }

      function onTurnStart(payload: TurnProjectionPayload) {
        if (!isSessionEvent(payload, sessionId)) return
        events.push({ type: "turn:start", payload })
      }

      function onTurnPatch(payload: PatchEnvelopePayload) {
        if (!isSessionEvent(payload, sessionId)) return
        events.push({ type: "turn:patch", payload })
      }

      function onTurnEnd(payload: TurnProjectionPayload) {
        if (!isSessionEvent(payload, sessionId)) return
        events.push({ type: "turn:end", payload })
      }

      function onSystemError(payload: SystemErrorPayload) {
        if (!isSessionEvent(payload, sessionId)) return
        events.push({ type: "system:error", payload })
        const error = new Error(payload.message || "run failed")
        if (!started) {
          failWithoutStop(error)
          return
        }
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
        }
        systemErrorTimeout = setTimeout(() => {
          systemErrorTimeout = null
          fail(error)
        }, SYSTEM_ERROR_CHAT_END_GRACE_MS)
      }

      function onChatEnd(payload: ChatEndPayload) {
        if (!isSessionEvent(payload, sessionId)) return
        events.push({ type: "chat:end", payload })
        chatRunId = typeof payload.chat_run_id === "string" ? payload.chat_run_id : chatRunId
        if (payload.status === "failed") {
          failWithoutStop(new Error(errorMessageFromResult(payload.result) ?? "run failed"))
          return
        }
        finish(payload)
      }

      socket.on("chat:start", onChatStart)
      socket.on("turn:start", onTurnStart)
      socket.on("turn:patch", onTurnPatch)
      socket.on("turn:end", onTurnEnd)
      socket.on("chat:end", onChatEnd)
      socket.on("system:error", onSystemError)
      socket.emit("session:subscribe", { session_id: sessionId, event_format: "projection" })
      socket.emit("chat:send", buildChatSendPayload(sessionId, message, options))
    })
  }

  async collectTrace(run: RunResult): Promise<RunTrace> {
    const history = await this.client.sessions.getSessionHistory(run.sessionId)
    return {
      events: run.events,
      history: history.nodes,
      result: run.result,
      configSnapshot: collectConfigSnapshot(run.events),
    }
  }
}

function buildChatSendPayload(
  sessionId: string,
  message: string,
  options: RunOptions,
): ChatSendPayload {
  return {
    session_id: sessionId,
    message: message as unknown as ChatSendPayload["message"],
    headless: options.headless ?? false,
    output_schema: options.outputSchema ?? null,
    runtime_env: options.runtimeEnv ?? null,
    compaction_ratio: options.compactionRatio ?? null,
    model: options.model ?? null,
  }
}

function collectConfigSnapshot(events: unknown[]): Record<string, unknown> {
  const chatStart = events.find((event) => {
    if (!isRecord(event) || event.type !== "chat:start") return false
    return isRecord(event.payload)
  })
  if (!isRecord(chatStart) || !isRecord(chatStart.payload)) {
    return {}
  }
  return chatStart.payload
}

function errorMessageFromResult(result: unknown): string | null {
  if (isRecord(result) && typeof result.err_msg === "string" && result.err_msg) {
    return result.err_msg
  }
  return null
}

function isSessionEvent(payload: { session_id?: string | null }, sessionId: string): boolean {
  return !payload.session_id || payload.session_id === sessionId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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
      const detailText = JSON.stringify(detail)
      finish(() =>
        reject(new Error(`socket connection timed out after ${timeoutMs}ms: ${detailText}`)),
      )
    }, timeoutMs)
    const onConnect = () => finish(resolve)
    const onConnectError = (error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error("socket connection failed")))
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
