import type { BladeClient } from "./blade-client"
import type { PackRecordQuery } from "./resources/pack-records"

/** A sandboxed pack page has an opaque origin. Bind authority to its Window,
 * current account lifetime, and parent-selected pack rather than payload claims. */
export function attachPackPageBridge(options: {
  client: BladeClient
  frame: Window
  pack: string
  collections: readonly string[]
  openSession: (sessionId: string) => void
  host?: Window
}): () => void {
  const { client, frame, pack, collections, openSession } = options
  const host = options.host ?? window
  const controller = new AbortController()
  const subscriptions = new Map<string, () => void>()
  const send = (value: unknown) => { if (!controller.signal.aborted) frame.postMessage(value, "*") }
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
