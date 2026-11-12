import { vi } from "vitest"
import type { BladeClient } from "../../src/blade-client"
import type { AgentSession, DeliveryReceipt, SendOptions } from "../../src/session/agent-session"
import type { SessionRunResult } from "../../src/resources/sessions"
import { HeadlessResource } from "../../src/resources/headless"

/** Controlled BA persistence boundary; result storage precedes its notification. */
export function headlessHarness() {
  const handlers = new Map<string, Set<() => void>>()
  const changes = new Set<() => void>()
  const receipts = new Map<string, DeliveryReceipt>()
  const results = new Map<string, SessionRunResult>()
  const sends: Array<{ content: unknown; options: SendOptions; resolve: (r: DeliveryReceipt) => void }> = []
  let holds = 0
  const state = { connection: "connected", queue: { revision: 0 } }
  const fire = (name: string) => { for (const listener of [...handlers.get(name) ?? []]) listener() }
  const changed = () => { for (const listener of [...changes]) listener() }
  const session = {
    getState: () => state,
    on: (name: string, listener: () => void) => {
      const set = handlers.get(name) ?? new Set(); set.add(listener); handlers.set(name, set)
      return () => set.delete(listener)
    },
    subscribe: (listener: () => void) => { changes.add(listener); return () => changes.delete(listener) },
    send: vi.fn((content: unknown, options: SendOptions) => new Promise<DeliveryReceipt>((resolve, reject) => {
      const abort = () => reject(options.signal?.reason)
      options.signal?.addEventListener("abort", abort, { once: true })
      sends.push({ content, options, resolve: receipt => { options.signal?.removeEventListener("abort", abort); resolve(receipt) } })
    })),
    getDelivery: vi.fn(async (requestId: string): Promise<DeliveryReceipt> => receipts.get(requestId) ?? { requestId, status: "not_found" }),
    cancelQueuedMessage: vi.fn(async (_id: string) => ({ ok: true })),
    stop: vi.fn(async (runId: string): Promise<Record<string, unknown>> => ({ status: "stopping", chat_run_id: runId })),
    dispose: vi.fn(() => { holds-- }),
  }
  const client = {
    socket: vi.fn(() => { throw new Error("Headless must not create a parallel socket transport") }),
    hub: { connect: vi.fn(async () => { holds++; return session as unknown as AgentSession }), disposeAll: vi.fn() },
    sessions: {
      createSessionWithRequest: vi.fn(async () => ({ session_id: "s1" })),
      getRunResult: vi.fn(async (_sid: string, runId: string) => results.get(runId) ?? null),
    },
  }
  const resource = new HeadlessResource(client as unknown as BladeClient)
  const accepted = (index = 0, executionId: string | null = "mine", queueStatus = "consumed", ack = true) => {
    const send = sends[index]
    const receipt: DeliveryReceipt = { requestId: send.options.requestId!, status: "accepted", itemId: `item-${index}`, queueStatus, executionId }
    receipts.set(receipt.requestId, receipt)
    if (ack) send.resolve(receipt)
    return receipt
  }
  const ended = (runId: string, result: unknown = { result: "done" }, status: SessionRunResult["status"] = "completed") => {
    results.set(runId, { kind: "run_end", run_id: runId, status, structured_result: result })
    fire("chatEnd")
  }
  return { resource, client, session, sends, receipts, results, accepted, ended, fire,
    changed, state, holds: () => holds,
    listeners: () => changes.size + [...handlers.values()].reduce((n, listeners) => n + listeners.size, 0),
    ready: async () => { for (let n = 0; n < 12; n++) await Promise.resolve() },
  }
}
