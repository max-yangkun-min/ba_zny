import type { BladeClient } from "./blade-client"
import type { PackRecordQuery } from "./resources/pack-records"

export interface PackPageSessions {
  create(input: { tag?: string; title?: string; request_id?: string }, signal: AbortSignal): Promise<{ session_id: string }>
  send(sessionId: string, message: string, signal: AbortSignal, requestId?: string): Promise<boolean>
}

function readRequestId(value: unknown): string | undefined {
  if (value === undefined) return
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || [...value].length > 128) {
    throw new Error("请求标记无效")
  }
  return value
}

/** A sandboxed pack page has an opaque origin. Bind authority to its Window,
 * current account lifetime, and parent-selected pack rather than payload claims. */
export function attachPackPageBridge(options: {
  client: BladeClient
  frame: Window
  pack: string
  collections: readonly string[]
  openSession: (sessionId: string) => void
  sessions?: PackPageSessions
  openPage?: (target: string) => boolean
  host?: Window
}): () => void {
  const { client, frame, pack, collections, openSession, sessions, openPage } = options
  const host = options.host ?? window
  const controller = new AbortController()
  const subscriptions = new Map<string, () => void>()
  const send = (value: unknown) => { if (!controller.signal.aborted) frame.postMessage(value, "*") }
  const signal = controller.signal
  const sendMessage = async (sessionId: string, message: string, requestId?: string) => {
    signal.throwIfAborted()
    const accepted = sessions && (requestId === undefined
      ? await sessions.send(sessionId, message, signal)
      : await sessions.send(sessionId, message, signal, requestId))
    if (!accepted) throw new Error("消息暂时无法发送")
  }
  const changed = (collection: string) => send({ type: "blade:pack:records_changed", collection })
  const receive = async (event: MessageEvent) => {
    if (event.source !== frame || controller.signal.aborted) return
    const request: unknown = event.data
    if (!request || typeof request !== "object") return
    const { type, id, method, params } = request as Record<string, unknown>
    if (type !== "blade:pack:request" || typeof id !== "string" || !id || id.length > 128) return
    const reply = (result: unknown) => send({ type: "blade:pack:response", id, result })
    try {
      if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("请求内容无效")
      const input = params as Record<string, unknown>
      if (method === "session.openByTag") {
        if (typeof input.tag !== "string" || !input.tag || input.tag.length > 256) throw new Error("案件标记无效")
        const result = await client.packs.sessionByTag(pack, input.tag, { signal: controller.signal })
        if (controller.signal.aborted) return
        reply(result)
        openSession(result.session_id)
        return
      }
      if (method === "session.create") {
        if (!sessions) throw new Error("此页面无法新建对话")
        const { tag, title, message } = input
        if (tag !== undefined && typeof tag !== "string") throw new Error("对话标签无效")
        if (title !== undefined && typeof title !== "string") throw new Error("对话名称无效")
        if (message !== undefined && (typeof message !== "string" || !message.trim())) throw new Error("消息内容无效")
        const requestId = readRequestId(input.request_id)
        const created = await sessions.create({ tag, title, ...(requestId === undefined ? {} : { request_id: requestId }) }, signal)
        if (message !== undefined) await sendMessage(created.session_id, message, requestId)
        reply(created)
        return
      }
      if (method === "session.status" || method === "session.send" || method === "session.open") {
        const sessionId = input.session_id
        if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128) throw new Error("对话不存在")
        if (method === "session.status") {
          reply(await client.packs.sessionStatus(pack, sessionId, { signal }))
          return
        }
        await client.packs.sessionMembership(pack, sessionId, { signal })
        signal.throwIfAborted()
        if (method === "session.open") {
          reply({ session_id: sessionId })
          openSession(sessionId)
        } else {
          if (typeof input.message !== "string" || !input.message.trim()) throw new Error("消息内容无效")
          await sendMessage(sessionId, input.message, readRequestId(input.request_id))
          reply({ accepted: true })
        }
        return
      }
      if (method === "nav.open") {
        if (typeof input.target !== "string" || !openPage?.(input.target)) throw new Error("此页面无法打开")
        reply({ opened: true })
        return
      }
      if (method === "clipboard.copy") {
        if (typeof input.text !== "string" || input.text.length > 20000) throw new Error("复制内容无效")
        await host.navigator.clipboard.writeText(input.text)
        reply({ copied: true })
        return
      }
      if (method === "events.emit") {
        if (typeof input.type !== "string" || typeof input.dedupe_key !== "string" || input.payload === undefined) throw new Error("来函内容无效")
        reply(await client.packs.emitEvent(pack, { type: input.type, payload: input.payload, dedupe_key: input.dedupe_key }, { signal: controller.signal }))
        return
      }
      if (method === "events.get") {
        if (typeof input.id !== "string" || !input.id || input.id.length > 128) throw new Error("来函标记无效")
        reply(await client.packs.event(pack, input.id, { signal: controller.signal }))
        return
      }
      if (method === "hook.get" || method === "hook.rotate") {
        reply(await client.packs.hookKey(pack, method === "hook.rotate", { signal: controller.signal }))
        return
      }
      if (typeof input.collection !== "string" || !collections.includes(input.collection)) throw new Error("此页面无法访问该数据表")
      const collection = input.collection
      switch (method) {
        case "records.clearSimulated":
          reply(await client.packs.clearSimulated(pack, collection, { signal: controller.signal }))
          changed(collection)
          return
        case "records.list": {
          const query: PackRecordQuery = {}
          if (input.filter !== undefined) {
            if (!input.filter || typeof input.filter !== "object" || Array.isArray(input.filter)
              || Object.values(input.filter).some((v) => !["string", "number", "boolean"].includes(typeof v))) throw new Error("筛选条件无效")
            query.filter = input.filter as PackRecordQuery["filter"]
          }
          for (const key of ["limit", "offset"] as const) {
            if (input[key] !== undefined) {
              if (typeof input[key] !== "number" || !Number.isInteger(input[key])) throw new Error("查询范围无效")
              query[key] = input[key]
            }
          }
          reply(await client.packs.records.list(pack, collection, query, { signal: controller.signal }))
          return
        }
        case "records.subscribe":
          if (!subscriptions.has(collection)) subscriptions.set(collection, client.packs.records.onChanged(pack, collection, () => changed(collection)))
          reply({ subscribed: true })
          changed(collection)
          return
        case "records.unsubscribe":
          subscriptions.get(collection)?.()
          subscriptions.delete(collection)
          reply({ subscribed: false })
          return
        default:
          throw new Error("此页面不支持该操作")
      }
    } catch (error) {
      send({ type: "blade:pack:response", id, error: error instanceof Error ? error.message : "操作暂时无法完成" })
    }
  }
  host.addEventListener("message", receive)
  send({ type: "blade:pack:ready" })
  return () => {
    controller.abort()
    host.removeEventListener("message", receive)
    for (const off of subscriptions.values()) off()
    subscriptions.clear()
  }
}

/** Publish only a session that the server confirms belongs to this account and pack. */
export async function postPackPageContext(
  client: BladeClient,
  frame: Window,
  pack: string,
  sessionId: string | null,
  signal: AbortSignal,
): Promise<void> {
  let ownedSessionId: string | null = null
  if (sessionId && !signal.aborted) {
    try {
      const result = await client.packs.sessionMembership(pack, sessionId, { signal })
      if (result.session_id === sessionId) ownedSessionId = sessionId
    } catch {
      // A session that cannot be verified remains private.
    }
  }
  if (!signal.aborted) frame.postMessage({ type: "blade:pack:context", session_id: ownedSessionId }, "*")
}
