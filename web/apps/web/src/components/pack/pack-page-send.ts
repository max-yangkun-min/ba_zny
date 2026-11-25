import { captureClientInputTime } from "@blade-hq/agent-client/internal"
import { sha256 } from "@noble/hashes/sha256"
import { bytesToHex } from "@noble/hashes/utils"
import { withSession } from "@/agent/runtime/session-actions"

export function sendPackSessionMessage(
  userId: string,
  pack: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
  requestId?: string,
): Promise<boolean> {
  const scopedId = requestId === undefined ? undefined
    : `pack:${bytesToHex(sha256(JSON.stringify([userId, pack, requestId])))}`
  return withSession(sessionId, async (session) => {
    signal.throwIfAborted()
    const receipt = await session.send(message, {
      // Use the persisted session mode for every pack input. Keyed retries
      // also use the server's first admission timestamp.
      ...(scopedId === undefined ? captureClientInputTime() : { requestId: scopedId }),
      signal,
      queueWhenRunning: true,
      releaseNativeWait: false,
    })
    return receipt.status === "accepted"
  })
}
