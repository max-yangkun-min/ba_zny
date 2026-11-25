import type { BladeClient, PackPageSessionEvents } from "@blade-hq/agent-client"

export function packPageSessionEvents(client: BladeClient): PackPageSessionEvents {
  return {
    subscribe(sessionId, listener, hasSubmitted) {
      const delivered = new Set<string>()
      const off = client.hub.on("runEnded", (event) => {
        if (event.sessionId !== sessionId || event.queued || !hasSubmitted()) return
        const status = event.status === "interrupted" ? "stopped" : event.status
        if (status !== "completed" && status !== "failed" && status !== "stopped") return
        // Durable terminal records have an execution ID. Playback events do not.
        const runId = event.chatRunId
        if (!runId || delivered.has(runId)) return
        delivered.add(runId)
        listener(status)
      })
      const unwatch = client.hub.watchStatus(sessionId)
      return () => { off(); unwatch() }
    },
  }
}
