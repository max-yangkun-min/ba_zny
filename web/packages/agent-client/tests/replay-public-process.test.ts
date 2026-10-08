import { expect, it } from "vitest"
import { BladeClient } from "../src/blade-client"

// Started explicitly by the guarded Python process test with an isolated public
// Socket/REST server, real Go writer/runner and local deterministic model.
it.runIf(Boolean(process.env.BLADE_REPLAY_PUBLIC_URL))("public replay stop settles loading and allows one ordinary run", async () => {
  const baseUrl = process.env.BLADE_REPLAY_PUBLIC_URL!
  const sessionId = process.env.BLADE_REPLAY_PUBLIC_SESSION!
  const client = new BladeClient({ baseUrl, token: "fixture" })
  client.socket().io.opts.transports = ["polling"]
  try {
    const session = await client.sessions.connect(sessionId)
    expect(await session.send("hello")).toBe(true)
    expect(session.getState().isStreaming).toBe(true)
    const stopped = await session.stop()
    expect(stopped.status).toBe("stopped")
    expect(session.getState().isStreaming).toBe(false)
    await session.exitReplay()
    expect(session.getState().replay?.isReplay).toBe(false)
    expect(await session.send("ordinary input")).toBe(true)
    // Acceptance and durable completion arrive on different channels. Wait for
    // the new run to finish; a prior replay-stop frame can already be non-streaming.
    await expect.poll(() => session.getState().status, { timeout: 5000 }).toBe("completed")
    expect(session.getState().isStreaming).toBe(false)
    session.dispose()
  } finally {
    client.socket().disconnect()
  }
}, 15000)
