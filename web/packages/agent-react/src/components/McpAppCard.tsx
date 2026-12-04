import { BladeApiError, type BladeClient } from "@blade-hq/agent-client"
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge"
import { useContext, useEffect, useMemo, useRef, useState } from "react"
import { useOptionalBladeClient } from "../context"
import { randomId } from "../lib/random-id"
import { McpAppFrame, type McpAppFrameProps } from "./McpAppFrame"
import { McpAppMessageContext } from "./mcp-app-context"
import type { McpAppCardProps, McpAppTransport } from "./mcp-app-types"

function isConflictError(error: unknown): boolean {
  if (error instanceof BladeApiError && error.status === 409) return true
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 409
  )
}

function createClientTransport(client: BladeClient, sessionId: string, sourceId: string): McpAppTransport {
  return {
    getArchive: (options) => client.sessions.getMcpApp(sessionId, sourceId, options),
    callTool: (body, options) => client.sessions.callMcpApp(sessionId, sourceId, body, options),
    subscribeChanged: (listener) => client.sessions.onMcpAppChanged(sessionId, sourceId, listener),
    getContext: (options) => client.sessions.getMcpAppContext(sessionId, sourceId, options),
    updateContext: (body, options) => client.sessions.updateMcpAppContext(sessionId, sourceId, body, options),
  }
}

export function McpAppCard({
  sessionId,
  sourceId,
  client: suppliedClient,
  transport: suppliedTransport,
  onMessage: suppliedOnMessage,
}: McpAppCardProps) {
  const contextClient = useOptionalBladeClient()
  const contextMessage = useContext(McpAppMessageContext)
  const client = suppliedClient ?? contextClient
  const onMessage = suppliedOnMessage ?? contextMessage
  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage

  const defaultTransport = useMemo(
    () => (!suppliedTransport && client && sessionId ? createClientTransport(client, sessionId, sourceId) : null),
    [suppliedTransport, client, sessionId, sourceId],
  )
  const transport = suppliedTransport ?? defaultTransport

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
    const active = transport
    const start = async () => {
      if (!active) throw new Error("应用会话不可用")
      const archive = await active.getArchive({ signal: controller.signal })
      if (disposed) return
      const handlers: McpAppFrameProps = {
        html: archive.html,
        resourceMeta: archive.resourceMeta,
        title: archive.plugin,
        toolInfo: archive.toolInfo,
      }
      handlers.onReady = (bridge) => {
        offChanged?.()
        setError(null)
        const refresh = (restoreView = false) => {
          const revision = ++refreshRevision
          void active.getArchive({ signal: controller.signal }).then(async (latest) => {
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
        offChanged = active.subscribeChanged?.(() => refresh())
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
          const result = await active.callTool({
            request_id: requestId, name: params.name, arguments: params.arguments ?? {},
          }, { signal: callController.signal })
          return result.response as Awaited<ReturnType<NonNullable<AppBridge["oncalltool"]>>>
        } finally {
          for (const signal of signals) signal.removeEventListener("abort", abort)
        }
      }
      if (onMessageRef.current) {
        handlers.sendMessage = async ({ content }, extra) => {
          if (disposed || !onMessageRef.current) throw new Error("当前会话不能接收应用消息")
          const requestId = String(extra.mcpReq.id)
          if (deliveredMessages.has(requestId)) return {}
          if (JSON.stringify(content).length > 65536 || content.some((part) => part.type !== "text")) {
            throw new Error("应用消息仅支持不超过 64 KiB 的文本")
          }
          const text = content.map((part) => part.type === "text" ? part.text : "").join("\n")
          if (!text.trim()) throw new Error("应用消息为空")
          onMessageRef.current({ sessionId: sessionId ?? "", sourceId, label: archive.plugin, content: text })
          deliveredMessages.add(requestId)
          return {}
        }
      }
      if (active.getContext && active.updateContext) {
        const getContext = active.getContext
        const updateContext = active.updateContext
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
            const current = await getContext({ signal: controller.signal }).catch(() => null)
            return updateContext({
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
            } catch (err) {
              if (!isConflictError(err)) throw err
              await submit()
            }
            deliveredContextUpdates.add(requestId)
            return {}
          })
          contextUpdates = update.catch(() => {})
          return update
        }
      }
      window.clearTimeout(timer)
      setSurface(handlers)
    }
    void start().catch((err: unknown) => {
      window.clearTimeout(timer)
      if (!disposed) setError(err instanceof Error ? err.message : "应用加载失败")
    })
    return () => {
      disposed = true
      window.clearTimeout(timer)
      offChanged?.()
      controller.abort()
    }
  }, [transport, sessionId, sourceId])

  return <McpAppFrame {...surface} error={error} />
}
