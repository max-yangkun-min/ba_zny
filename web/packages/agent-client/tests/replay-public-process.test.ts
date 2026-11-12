import { expect, it } from "vitest"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { BladeClient } from "../src/blade-client"

it.runIf(Boolean(process.env.BLADE_REPLAY_PUBLIC_URL) && !process.env.BLADE_REPLAY_INTENT)("public replay stop settles loading and allows one ordinary run", async () => {
  const baseUrl = process.env.BLADE_REPLAY_PUBLIC_URL!
  const sessionId = process.env.BLADE_REPLAY_PUBLIC_SESSION!
  const client = new BladeClient({ baseUrl, token: "fixture" })
  client.socket().io.opts.transports = ["polling"]
  try {
    const session = await client.sessions.connect(sessionId)
    const first = await session.send("hello")
    expect(first).toMatchObject({ status: "accepted" })
    await expect.poll(() => session.getState().isStreaming, { timeout: 5000 }).toBe(true)
    expect(session.getState().isStreaming).toBe(true)
    const delivery = await session.getDelivery(first.requestId)
    expect(delivery.executionId).toBeTruthy()
    const stopped = await session.stop(delivery.executionId!)
    expect(["stopped", "stopping"]).toContain(stopped.status)
    await expect.poll(async () => {
      const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=${sessionId}`)).json()
      return facts.entries.some((entry: Record<string, unknown>) => entry.kind === "run_end" && entry.run_id === delivery.executionId)
    }, { timeout: 5000 }).toBe(true)
    await session.exitReplay()
    expect(session.getState().replay?.isReplay).toBe(false)
    expect(await session.send("ordinary input")).toMatchObject({ status: "accepted" })
    await expect.poll(() => session.getState().status, { timeout: 5000 }).toBe("completed")
    expect(session.getState().isStreaming).toBe(false)
    session.dispose()
  } finally {
    client.socket().disconnect()
  }
}, 15000)


it.runIf(Boolean(process.env.BLADE_REPLAY_INTENT))("restarted sender retains only original input after a lost replay ACK", async () => {
  const path = process.env.BLADE_REPLAY_INTENT!
  const restored = existsSync(path)
  const intent = restored ? JSON.parse(readFileSync(path, "utf8")) : { content: "different input", options: { requestId: "sdk-replay-restart" } }
  if (!restored) writeFileSync(path, JSON.stringify(intent))
  const controller = new AbortController()
  const client = new BladeClient({ baseUrl: process.env.BLADE_REPLAY_PUBLIC_URL!, token: "fixture", commandTransport: async (event, payload, send) => {
    const ack = await send()
    if (!restored && event === "chat:append" && (ack.delivery as Record<string, unknown> | undefined)?.status === "accepted") {
      controller.abort(new Error("lost ACK; sender exits"))
      return new Promise(() => {})
    }
    return ack
  } })
  client.socket().io.opts.transports = ["polling"]
  const session = await client.sessions.connect(process.env.BLADE_REPLAY_PUBLIC_SESSION!)
  session.on("replayMismatch", ({ respond }) => {
    expect(restored).toBe(false)
    respond(process.env.BLADE_REPLAY_RESOLUTION as "keep_replay" | "continue_replay")
  })
  try {
    if (!restored) await expect(session.send(intent.content, { ...intent.options, signal: controller.signal })).rejects.toThrow("lost ACK")
    else expect(await session.send(intent.content, intent.options)).toMatchObject({ status: "accepted", requestId: intent.options.requestId })
  } finally { session.dispose(); client.socket().disconnect() }
}, 15000)
