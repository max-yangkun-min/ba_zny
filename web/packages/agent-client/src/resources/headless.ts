import type { TopicAssetRef } from "../schemas/topic-assets"
import type { BladeClient } from "../blade-client"
import { createClientRequestId, type AgentSession, type DeliveryReceipt } from "../session/agent-session"
import { isRecord } from "../shared/type-guards"

export type JsonSchemaObject = Record<string, unknown>

export interface HeadlessRunOptions {
  requestId?: string
  schema?: JsonSchemaObject | null
  model?: string | null
  timeoutMs?: number
  /** Assets explicitly selected for this message in a topic-linked session. */
  refs?: import("../schemas/plugin-refs").MessageRef[]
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

const CLEANUP_ACK_TIMEOUT_MS = 35_000

type StopDelivery = { status: "confirmed" | "unconfirmed"; phase: "send_ack" | "stop_ack"; chat_run_id: string | null; reason?: string; ack?: unknown }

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
    if ((options.refs?.length ?? 0) > 20) throw new HeadlessError("每条消息最多选择 20 个引用")
    if ((options.topicAssetRefs?.length ?? 0) > 20) throw new HeadlessError("每条消息最多引用 20 个主题资产")
    const requestId = options.requestId ?? createClientRequestId()
    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? 300_000
    let session: AgentSession | undefined
    let executionId: string | null = null
    let settled = false
    let checking = false
    let checkAgain = false
    let lookupRetry: ReturnType<typeof globalThis.setTimeout> | undefined
    let lookupFailures = 0
    let previousConnection: string | undefined
    let previousRevision = -1
    const unsubscribers: Array<() => void> = []
    return new Promise((resolve, reject) => {
      const timeout = globalThis.setTimeout(() => fail(new HeadlessError(`headless run timed out after ${timeoutMs}ms`, {
        session_id: sessionId, requestId, chat_run_id: executionId,
      })), timeoutMs)
      const release = async (error?: unknown) => {
        globalThis.clearTimeout(timeout)
        globalThis.clearTimeout(lookupRetry)
        controller.abort(error ?? new Error("headless observation complete"))
        for (const unsubscribe of unsubscribers) unsubscribe()
        if (error !== undefined && session) {
          const delivery = await this.stopInput(session, requestId, Date.now() + CLEANUP_ACK_TIMEOUT_MS)
          if (error instanceof HeadlessError && isRecord(error.detail)) error.detail.stop_delivery = delivery
          if (delivery.status !== "confirmed") console.warn("[agent-client] headless stop delivery unconfirmed", { session_id: sessionId, requestId, ...delivery })
        }
        session?.dispose() // Return this holder; never dispose the shared hub.
      }
      const finish = (result: T | string) => {
        if (settled) return
        settled = true
        void release().then(() => resolve(returnEnvelope ? { session_id: sessionId, chat_run_id: executionId, result } : result), reject)
      }
      function fail(error: unknown, stop = true) {
        if (settled) return
        settled = true
        void release(stop ? error : undefined).then(() => reject(error), () => reject(error))
      }
      const check = async () => {
        if (settled || !session) return
        if (checking) { checkAgain = true; return }
        checking = true
        globalThis.clearTimeout(lookupRetry)
        lookupRetry = undefined
        try {
          do {
            checkAgain = false
            const receipt = await session.getDelivery(requestId)
            if (settled || receipt.status !== "accepted") return
            if (receipt.queueStatus === "cancelled") { fail(new HeadlessError("headless input was cancelled", receipt), false); return }
            if (!receipt.executionId) continue
            executionId = receipt.executionId
            // The owner endpoint reads committed run_end by exact execution,
            // independently of the latest run, active branch and message window.
            const ended = await this.client.sessions.getRunResult(sessionId, executionId, { signal: controller.signal })
            lookupFailures = 0
            if (settled || !ended) continue
            if (ended.status !== "completed") {
              fail(new HeadlessError(ended.error || errorMessageFromResult(ended.structured_result) || `headless run ${ended.status}`, {
                session_id: sessionId, requestId, chat_run_id: executionId, result: ended,
              }), false)
              return
            }
            finish(normalizeResult<T>(ended.structured_result, Boolean(options.schema)))
          } while (checkAgain && !settled)
        } catch (error) {
          // Retry failed observations within the existing run deadline. A successful
          // nonterminal response still waits for notifications, without polling.
          if (!settled) {
            if (controller.signal.aborted) fail(error)
            else lookupRetry = globalThis.setTimeout(() => { lookupRetry = undefined; void check() }, Math.min(250 * 2 ** Math.min(lookupFailures++, 3), 2000))
          }
        } finally {
          checking = false
          if (checkAgain && !settled) { checkAgain = false; void check() }
        }
      }
      void (async () => {
        const connected = await this.client.hub.connect(sessionId)
        if (settled) { connected.dispose(); return }
        session = connected
        unsubscribers.push(session.on("chatEnd", () => { void check() }))
        unsubscribers.push(session.on("message", () => { void check() }))
        unsubscribers.push(session.subscribe(() => {
          const state = session!.getState()
          if (state.connection !== previousConnection || state.queue.revision !== previousRevision) {
            previousConnection = state.connection
            previousRevision = state.queue.revision
            if (state.connection === "connected") void check()
          }
        }))
        const receipt = await session.send(prompt, {
          requestId, signal: controller.signal, headless: true, outputSchema: options.schema ?? undefined,
          model: options.model ?? undefined, refs: options.refs, topicAssetRefs: options.topicAssetRefs,
          queueWhenRunning: true,
        })
        if (settled) return
        if (receipt.status !== "accepted") { fail(new HeadlessError(receipt.message || "headless input was rejected", receipt), false); return }
        executionId = receipt.executionId ?? null
        await check() // Includes a terminal result committed before the ACK.
      })().catch(error => { if (!settled) fail(error) })
    })
  }

  private async stopInput(session: AgentSession, requestId: string, deadline: number): Promise<StopDelivery> {
    let runId: string | null = null
    const operation = async (): Promise<StopDelivery> => {
      let receipt: DeliveryReceipt = await session.getDelivery(requestId)
      if (receipt.status !== "accepted") return { status: "unconfirmed", phase: "send_ack", chat_run_id: null, reason: "input_receipt_unconfirmed" }
      if (receipt.queueStatus === "cancelled") return { status: "confirmed", phase: "send_ack", chat_run_id: null, ack: receipt }
      if (receipt.queueStatus === "pending" && receipt.itemId) {
        const cancelled = await session.cancelQueuedMessage(receipt.itemId)
        if (cancelled.ok) return { status: "confirmed", phase: "send_ack", chat_run_id: null, ack: cancelled }
        // Claiming may win the queue transaction. Resolve the same input again.
        receipt = await session.getDelivery(requestId)
      }
      runId = receipt.executionId ?? null
      if (receipt.status !== "accepted" || !runId) return { status: "unconfirmed", phase: "send_ack", chat_run_id: null, reason: "execution_identity_unconfirmed" }
      const ack = await session.stop(runId)
      const confirmed = ack.ok !== false && ack.chat_run_id === runId && typeof ack.status === "string"
        && ["stopping", "stopped", "idle", "done", "interrupted"].includes(ack.status)
      return { status: confirmed ? "confirmed" : "unconfirmed", phase: "stop_ack", chat_run_id: runId, ...(confirmed ? {} : { reason: "invalid_stop_ack" }), ack }
    }
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    try {
      return await Promise.race([
        operation(),
        new Promise<StopDelivery>(resolve => { timer = globalThis.setTimeout(() => resolve({ status: "unconfirmed", phase: runId ? "stop_ack" : "send_ack", chat_run_id: runId, reason: "ack_timeout" }), Math.max(0, deadline - Date.now())) }),
      ])
    } catch { return { status: "unconfirmed", phase: runId ? "stop_ack" : "send_ack", chat_run_id: runId, reason: "cleanup_failed" } }
    finally { if (timer !== undefined) globalThis.clearTimeout(timer) }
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
