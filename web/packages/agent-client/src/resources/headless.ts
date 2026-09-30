import type { TopicAssetRef } from "../schemas/topic-assets"
import type { BladeClient } from "../blade-client"
import type { ChatEndPayload, ChatSendPayload, ChatStartPayload, SystemErrorPayload } from "../types/socket-events"
import { isRecord } from "../shared/type-guards"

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

    return new Promise<T | string | HeadlessRunInSessionResult<T>>((resolve, reject) => {
      let settled = false
      let stopSent = false
      let started = false
      let chatRunId: string | null = null
      let systemErrorTimeout: ReturnType<typeof setTimeout> | null = null
      const timeout = setTimeout(() => {
        fail(new HeadlessError(`headless run timed out after ${timeoutMs}ms`, { session_id, chat_run_id: chatRunId }))
      }, timeoutMs)

      const cleanup = (sendStop: boolean) => {
        clearTimeout(timeout)
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
          systemErrorTimeout = null
        }
        socket.off("chat:start", onChatStart)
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
        if (returnEnvelope) {
          resolve({ session_id, chat_run_id: chatRunId, result: value })
          return
        }
        resolve(value)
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
      const rejectAfterChatEnd = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup(false)
        reject(error)
      }

      function onChatStart(payload: ChatStartPayload) {
        if (payload.session_id && payload.session_id !== session_id) return
        started = true
      }

      function onSystemError(payload: SystemErrorPayload) {
        if (payload.session_id !== session_id) return
        if (!started) {
          failWithoutStop(new HeadlessError(payload.message || "headless run failed", {
            session_id,
            chat_run_id: chatRunId,
            event: payload,
          }))
          return
        }
        if (systemErrorTimeout) {
          clearTimeout(systemErrorTimeout)
        }
        systemErrorTimeout = setTimeout(() => {
          systemErrorTimeout = null
          fail(new HeadlessError(payload.message || "headless run failed", {
            session_id,
            chat_run_id: chatRunId,
            event: payload,
          }))
        }, SYSTEM_ERROR_CHAT_END_GRACE_MS)
      }

      function onChatEnd(payload: ChatEndPayload) {
        if (payload.session_id && payload.session_id !== session_id) return
        chatRunId = typeof payload.chat_run_id === "string" ? payload.chat_run_id : chatRunId
        const result = payload.result
        if (payload.status === "failed") {
          rejectAfterChatEnd(new HeadlessError(errorMessageFromResult(result) ?? "headless run failed", {
            session_id,
            chat_run_id: chatRunId,
            event: payload,
          }))
          return
        }
        try {
          finish(normalizeResult<T>(result, Boolean(options.schema)))
        } catch (error) {
          rejectAfterChatEnd(error)
        }
      }

      socket.on("chat:start", onChatStart)
      socket.on("chat:end", onChatEnd)
      socket.on("system:error", onSystemError)
      socket.emit("session:subscribe", {
        session_id,
        event_format: "raw",
      })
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
          if (response.status === "accepted") return
          rejectAfterChatEnd(
            new HeadlessError(response.message ?? "headless run was not accepted", response),
          )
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
