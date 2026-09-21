import { createSocket } from "../../../web/packages/agent-client/src/socket"

// The background owns the whole request, so closing the side panel cannot drop
// an in-flight send from the takeover drain. Subscriptions remain in the panel.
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
