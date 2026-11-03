import { BladeApiError } from "@blade-hq/agent-client"
import type { BladeClient } from "@blade-hq/agent-client/internal"
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge"
import { createContext, useContext, useEffect, useRef, useState } from "react"
import { useOptionalBladeClient } from "../context"
import { randomId } from "../lib/random-id"
import { McpAppFrame, type McpAppFrameProps } from "./McpAppFrame"

export interface McpAppMessage {
  sessionId: string
  sourceId: string
  label: string
  content: string
}

export const McpAppMessageContext = createContext<((message: McpAppMessage) => void) | null>(null)


export function McpAppCard({ sessionId, sourceId, client: suppliedClient, onMessage: suppliedOnMessage }: {
  sessionId: string
  sourceId: string
  client?: BladeClient
  onMessage?: (message: McpAppMessage) => void
}) {
  const contextClient = useOptionalBladeClient()
  const contextMessage = useContext(McpAppMessageContext)
  const client = suppliedClient ?? contextClient
  const onMessage = suppliedOnMessage ?? contextMessage
  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage
  const [surface, setSurface] = useState<McpAppFrameProps>({ resourceMeta: {} })
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    let offChanged: (() => void) | undefined
    let refreshRevision = 0
    setError(null)
    setSurface({ resourceMeta: {} })
    const timer = window.setTimeout(() => { if (!disposed) setError("应用连接超时") }, 20000)
    const start = async () => {
      if (!client) throw new Error("应用会话不可用")
      const archive = await client.sessions.getMcpApp(sessionId, sourceId, { signal: controller.signal })
      if (disposed) return
      const handlers: McpAppFrameProps = { html: archive.html, resourceMeta: archive.resourceMeta, title: archive.plugin }
      handlers.onReady = (bridge) => {
        offChanged?.()
        setError(null)
        const refresh = (restoreView = false) => {
          const revision = ++refreshRevision
          void client.sessions.getMcpApp(sessionId, sourceId, { signal: controller.signal }).then(async (latest) => {
            if (!disposed && revision === refreshRevision) {
              setError(null)
              if (restoreView && latest.previousToolResult) {
                await bridge?.sendToolInput({ arguments: latest.previousToolInput ?? {} })
                await bridge?.sendToolResult(latest.previousToolResult as Parameters<AppBridge["sendToolResult"]>[0])
              }
              await bridge?.sendToolInput({ arguments: latest.toolInput })
              await bridge?.sendToolResult(latest.toolResult as Parameters<AppBridge["sendToolResult"]>[0])
            }
          }).catch(() => { if (!disposed) setError("应用结果刷新失败") })
        }
        offChanged = client.sessions.onMcpAppChanged(sessionId, sourceId, () => refresh())
        refresh(true)
      }
      // 非安全上下文（http 部署）没有 crypto.randomUUID，必须走兼容实现。
      const instance = randomId()
      const deliveredMessages = new Set<string>()
      handlers.callTool = async (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        const requestId = `${instance}:${String(extra.mcpReq.id)}`
        const callController = new AbortController()
        const abort = () => callController.abort()
        const signals = [controller.signal, extra.mcpReq.signal]
        for (const signal of signals) {
          if (signal.aborted) abort()
          else signal.addEventListener("abort", abort, { once: true })
        }
        try {
          const result = await client.sessions.callMcpApp(sessionId, sourceId, {
            request_id: requestId, name: params.name, arguments: params.arguments ?? {},
          }, { signal: callController.signal })
          return result.response as Awaited<ReturnType<NonNullable<AppBridge["oncalltool"]>>>
        } finally {
          for (const signal of signals) signal.removeEventListener("abort", abort)
        }
      }
      handlers.sendMessage = async ({ content }, extra) => {
        if (disposed || !onMessageRef.current) throw new Error("当前会话不能接收应用消息")
        const requestId = String(extra.mcpReq.id)
        if (deliveredMessages.has(requestId)) return {}
        if (JSON.stringify(content).length > 65536 || content.some((part) => part.type !== "text")) {
          throw new Error("应用消息仅支持不超过 64 KiB 的文本")
        }
        const text = content.map((part) => part.type === "text" ? part.text : "").join("\n")
        if (!text.trim()) throw new Error("应用消息为空")
        onMessageRef.current({ sessionId, sourceId, label: archive.plugin, content: text })
        deliveredMessages.add(requestId)
        return {}
      }
      const deliveredContextUpdates = new Set<string>()
      let contextUpdates: Promise<unknown> = Promise.resolve()
      handlers.updateModelContext = async ({ content, structuredContent }, extra) => {
        if (disposed) throw new Error("应用已关闭")
        const requestId = `${instance}:${String(extra.mcpReq.id)}`
        if (deliveredContextUpdates.has(requestId)) return {}
        const parts = content ?? []
        if (parts.some((part) => part.type !== "text")) throw new Error("应用上下文仅支持文本")
        const text = parts.map((part) => part.type === "text" ? part.text : "").join("\n").trim()
        const body = [text, structuredContent ? JSON.stringify(structuredContent) : ""].filter(Boolean).join("\n\n")
        if (!body.trim()) throw new Error("应用上下文为空")
        if (new TextEncoder().encode(body).length > 65536) throw new Error("应用上下文仅支持不超过 64 KiB 的文本")
        const submit = async () => {
          const current = await client.sessions
            .getMcpAppContext(sessionId, sourceId, { signal: controller.signal })
            .catch(() => null)
          return client.sessions.updateMcpAppContext(sessionId, sourceId, {
            request_id: requestId,
            expected_revision: current?.revision ?? null,
            content: body,
          }, { signal: controller.signal })
        }
        const update = contextUpdates.then(async () => {
          if (disposed) throw new Error("应用已关闭")
          if (deliveredContextUpdates.has(requestId)) return {}
          try {
            await submit()
          } catch (error) {
            if (!(error instanceof BladeApiError) || error.status !== 409) throw error
            await submit()
          }
          deliveredContextUpdates.add(requestId)
          return {}
        })
        contextUpdates = update.catch(() => undefined)
        return update
      }
      window.clearTimeout(timer)
      setSurface(handlers)
    }
    void start().catch((failure: unknown) => {
      window.clearTimeout(timer)
      if (!disposed) setError(failure instanceof Error ? failure.message : "应用加载失败")
    })
    return () => {
      disposed = true
      window.clearTimeout(timer)
      controller.abort()
      offChanged?.()
    }
  }, [client, sessionId, sourceId])
  return <McpAppFrame {...surface} error={error} />
}
