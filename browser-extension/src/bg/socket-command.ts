import { BladeClient } from "../../../web/packages/agent-client/src/blade-client"
import type { SendOptions } from "../../../web/packages/agent-client/src/session/agent-session"
import type { MessageContent } from "../../../web/packages/agent-client/src/schemas/message"
import { createSocket } from "../../../web/packages/agent-client/src/socket"

export async function sendSocketCommand(baseUrl: string, token: string, event: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!token) throw new Error("请先登录 Blade Agent")
  const socket = createSocket({ baseUrl, token, transports: ["websocket"] })
  try {
    return await new Promise((resolve, reject) => {
      socket.once("connect_error", reject)
      socket.connect()
      // biome-ignore lint/suspicious/noExplicitAny: background validates the command allowlist
      ;(socket as any).timeout(30_000).emit(event, payload, (error: Error | null, ack?: Record<string, unknown>) => {
        if (error) reject(error)
        else resolve(ack ?? {})
      })
    })
  } finally {
    socket.disconnect()
  }
}


/** Background bot inputs use the same reliable submission as the side panel. */
export async function sendBackgroundInput(baseUrl: string, token: string, sessionId: string, message: MessageContent, options: SendOptions & { resumeQueue?: boolean }) {
  if (!token) throw new Error("请先登录 Blade Agent")
  const client = new BladeClient({ baseUrl, token, tokenStorage: "memory" })
  // MV3 workers do not provide XMLHttpRequest; use the existing background transport.
  client.socket().io.opts.transports = ["websocket"]
  try {
    const session = await client.hub.connect(sessionId)
    const { resumeQueue, ...intent } = options
    if (resumeQueue) {
      const resumed = await session.resumeQueue()
      if (!resumed.ok) throw new Error(resumed.message ?? "暂时无法继续任务")
    }
    const receipt = await session.send(message, intent)
    if (receipt.status !== "accepted") throw new Error(receipt.message ?? "输入未被接收")
    return receipt
  } finally {
    client.hub.disposeAll()
    client.hub.disconnect()
  }
}
