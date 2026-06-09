import type { BladeClient } from "../blade-client"
import type { ChatEndPayload, ChatSendPayload, SystemErrorPayload } from "../types/socket-events"

export type JsonSchemaObject = Record<string, unknown>

export interface HeadlessRunOptions {
  schema?: JsonSchemaObject | null
  model?: string | null
  timeoutMs?: number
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
  constructor(private client: BladeClient) {}

  async run<T = unknown>(prompt: string, options: HeadlessRunOptions & { schema: JsonSchemaObject }): Promise<T>
  async run(prompt: string, options?: HeadlessRunOptions): Promise<string>
  async run<T = unknown>(prompt: string, options: HeadlessRunOptions = {}): Promise<T | string> {
    const timeoutMs = options.timeoutMs ?? 300_000
    const { session_id } = await this.client.sessions.createSessionWithRequest({
      intent: prompt,
      model: options.model ?? null,
    })
    const socket = this.client.socket()
    await ensureSocketConnected(socket, timeoutMs)

    return new Promise<T | string>((resolve, reject) => {
      let settled = false
      let stopSent = false
      let systemErrorTimeout: ReturnType<typeof setTimeout> | null = null
      const timeout = setTimeout(() => {
        fail(new HeadlessError(`headless run timed out after ${timeoutMs}ms`, { session_id }))
      }, timeoutMs)

      const cleanup = (sendStop: boolean) => {
        clearTimeout(timeout)
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
          systemErrorTimeout = null
        }
        socket.off("chat:end", onChatEnd)
        socket.off("system:error", onSystemError)
        if (sendStop && !stopSent) {
          stopSent = true
          socket.emit("chat:stop", { session_id }, () => undefined)
        }
        socket.emit("session:unsubscribe", { session_id })
      }

      const finish = (value: T | string) => {
        if (settled) return
        settled = true
        cleanup(false)
        resolve(value)
      }
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup(true)
        reject(error)
      }
      const rejectAfterChatEnd = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup(false)
        reject(error)
      }

      function onSystemError(payload: SystemErrorPayload) {
        if (payload.session_id !== session_id) return
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
        }
        systemErrorTimeout = setTimeout(() => {
          systemErrorTimeout = null
          fail(new HeadlessError(payload.message || "headless run failed", payload))
        }, SYSTEM_ERROR_CHAT_END_GRACE_MS)
      }

      function onChatEnd(payload: ChatEndPayload) {
        if (payload.session_id && payload.session_id !== session_id) return
        const result = payload.result
        if (payload.status === "failed") {
          rejectAfterChatEnd(new HeadlessError(errorMessageFromResult(result) ?? "headless run failed", payload))
          return
        }
        try {
          finish(normalizeResult<T>(result, Boolean(options.schema)))
        } catch (error) {
          rejectAfterChatEnd(error)
        }
      }

      socket.on("chat:end", onChatEnd)
      socket.on("system:error", onSystemError)
      socket.emit("session:subscribe", { session_id })
      socket.emit("chat:send", {
        session_id,
        message: prompt as unknown as ChatSendPayload["message"],
        headless: true,
        output_schema: options.schema ?? null,
        model: options.model ?? null,
      })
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function ensureSocketConnected(socket: ReturnType<BladeClient["socket"]>, timeoutMs: number): Promise<void> {
  if (socket.connected) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => {
      finish(() => reject(new HeadlessError(`socket connection timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    const onConnect = () => finish(resolve)
    const onConnectError = (error: unknown) => {
      finish(() => reject(new HeadlessError("socket connection failed", error)))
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
