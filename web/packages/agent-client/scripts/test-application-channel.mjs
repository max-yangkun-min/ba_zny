import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { BladeApplicationClient, getTextContent } from "../dist/index.js"

const binary = process.argv[2]
const count = Number(process.argv[3] ?? 100)
if (!binary || !Number.isSafeInteger(count) || count < 3)
  throw new Error(
    "Usage: node scripts/test-application-channel.mjs <Go fixture binary> [users >= 3]",
  )
const server = spawn(binary, [], { stdio: ["ignore", "pipe", "inherit"] })
const [chunk] = await once(server.stdout, "data")
const baseUrl = chunk.toString().trim()
const application = new BladeApplicationClient({ baseUrl })
const delay = monitorEventLoopDelay({ resolution: 10 })
delay.enable()
const start = performance.now()
const clients = []
const sessions = []
const providers = []
const executions = new Map()
const received = new Set()
let callbacksAfterFailure = 0
const latencies = []
const waitFor = async (condition, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Condition timed out")
}
const stats = () =>
  fetch(`${baseUrl}/test/stats`).then((response) => response.json())
const call = (owner, provider, args, signal) =>
  fetch(`${baseUrl}/test/call`, {
    method: "POST",
    body: JSON.stringify({
      User: owner,
      Provider: provider,
      Capability: `capability-secret-${owner}`,
      Params: { sessionId: `session-${owner}`, name: "echo", arguments: args },
    }),
    signal,
  })
let cancelled
let entered
const enteredCall = new Promise((resolve) => {
  entered = resolve
})
const cancelledCall = new Promise((resolve) => {
  cancelled = resolve
})
try {
  const probe = new BladeApplicationClient({ baseUrl })
  try {
    for (let i = 0; i < 100; i++)
      probe.forUser(`inactive-${i}`, { token: `expired-${i}` })
    const client = probe.forUser("startup", { token: "token-startup" })
    let initialErrors = 0
    let subscribed = false
    let reported = false
    client.socket().on("connect_error", () => initialErrors++)
    client.socket().on("fixture:event", () => {
      subscribed = true
    })
    client.socket().on("system:error", () => {
      reported = true
    })
    const release = client.hub.watchStatus("session-startup")
    await waitFor(() => client.socket().connected && subscribed)
    assert.equal(
      initialErrors,
      2,
      "status-only demand did not recover from ticket and logical binding failures",
    )
    assert.equal(
      (await stats()).ticket_requests,
      2,
      "ticket retries scanned cached credentials",
    )
    client.socket().emit("session:unsubscribe", {
      session_id: "session-startup",
      fixture_fail: true,
    })
    await waitFor(() => reported)
    release()
  } finally {
    probe.dispose()
  }
  await waitFor(async () => (await stats()).connections === 0)
  for (let i = 0; i < count; i++) {
    const owner = `user-${i}`
    const client = application.forUser(owner, { token: `token-${owner}` })
    client.hub.configure({ restoreHistoricalCommands: false })
    client.socket().on("fixture:event", (data) => {
      assert.equal(data.user_id, owner)
      received.add(owner)
    })
    if (i === 0) {
      client.socket().on("fixture:event", () => {
        throw new Error("fixture listener failure")
      })
      client.socket().on("fixture:event", () => {
        callbacksAfterFailure++
      })
    }
    clients.push(client)
    for (const providerId of ["provider", "second"])
      providers.push(
        client.connectToolProvider({
          providerId,
          capability: `capability-secret-${owner}`,
          tools: [
            {
              name: "echo",
              inputSchema: { type: "object" },
              handler: async (args, context) => {
                assert.equal(context.sessionId, `session-${owner}`)
                executions.set(owner, (executions.get(owner) ?? 0) + 1)
                if (args.cancel) {
                  entered()
                  await new Promise((resolve) => {
                    context.signal.addEventListener(
                      "abort",
                      () => {
                        cancelled()
                        resolve()
                      },
                      { once: true },
                    )
                  })
                }
                return {
                  content: [{ type: "text", text: owner }],
                  structuredContent: { owner, value: args.value },
                }
              },
            },
          ],
        }),
      )
  }
  console.error("Awaiting providers")
  await Promise.all(providers.map((provider) => provider.ready()))
  const opened = await Promise.all(
    clients.map((client, i) => client.hub.connect(`session-user-${i}`)),
  )
  sessions.push(...opened)
  await waitFor(() => received.size === count)
  assert.ok(
    callbacksAfterFailure > 0,
    "a failing listener prevented later callbacks",
  )
  const connected = await stats()
  assert.equal(application.connectionCount, 2)
  assert.equal(connected.connections, 2)
  assert.equal(connected.tool_connections, 2)
  assert.equal(connected.users, count)
  assert.equal(connected.providers, count * 2)
  for (const [i, session] of sessions.entries()) {
    assert.equal(session.getState().connection, "connected")
    assert.equal(session.getState().queue.session_id, `session-user-${i}`)
  }
  await fetch(`${baseUrl}/test/presentation`)
  await waitFor(
    () =>
      getTextContent(sessions[0].getState().messages.at(-1)?.content ?? []) ===
      "shared-channel-answer",
  )
  const liveContent = sessions[0].getState().messages.at(-1).content
  sessions[0].dispose()
  sessions[0] = await clients[0].hub.connect("session-user-0")
  assert.deepEqual(
    sessions[0].getState().messages.at(-1).content,
    liveContent,
    "live and history projections differ",
  )
  const denied = await clients[0].requestCommand(
    "chat:queue:list",
    { session_id: "session-user-1" },
    2000,
  )
  assert.equal(denied.status, "error")
  await clients[0].requestCommand(
    "chat:send",
    { session_id: "session-user-0", client_request_id: "one-business-action" },
    2000,
  )
  const slow = clients[0].requestCommand(
    "chat:queue:list",
    { session_id: "session-user-0", block: true },
    5000,
  )
  await waitFor(async () => (await stats()).blocked === 1)
  // user-0 and user-2 share the same physical connection.
  const fast = await clients[2].requestCommand(
    "chat:queue:list",
    { session_id: "session-user-2" },
    2000,
  )
  assert.equal(fast.status, "ok")
  await fetch(`${baseUrl}/test/release`)
  await slow
  await Promise.all(
    clients.map(async (_, i) => {
      const began = performance.now()
      const response = await call(`user-${i}`, "provider", { value: i })
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.deepEqual(result.structuredContent, {
        owner: `user-${i}`,
        value: i,
      })
      latencies.push(performance.now() - began)
    }),
  )
  const abort = new AbortController()
  const pending = call("user-0", "second", { cancel: true }, abort.signal)
  await enteredCall
  abort.abort()
  await pending.catch(() => {})
  await cancelledCall
  const callsBefore = [...executions.entries()]
  const disconnections = clients.map(
    (client) =>
      new Promise((resolve) => client.socket().once("disconnect", resolve)),
  )
  await fetch(`${baseUrl}/test/disconnect`)
  await Promise.all(disconnections)
  console.error("Awaiting providers")
  await Promise.all(providers.map((provider) => provider.ready()))
  await waitFor(() => clients.every((client) => client.socket().connected))
  const recovered = await stats()
  assert.equal(recovered.connections, 2)
  assert.equal(recovered.tool_connections, 2)
  assert.equal(recovered.providers, count * 2)
  assert.equal(
    recovered.actions,
    1,
    "transport replayed an accepted business action",
  )
  assert.deepEqual(
    [...executions.entries()],
    callsBefore,
    "transport replayed a tool action",
  )
  // Replacing a credential rebinds this user and preserves other users' channels.
  console.error("Refreshing credential")
  clients[0].setToken("token-user-0:refreshed")
  await Promise.all(providers.slice(0, 2).map((provider) => provider.ready()))
  await waitFor(() => clients[0].socket().connected)
  const refreshed = await call("user-0", "provider", { value: "refreshed" })
  assert.equal(refreshed.status, 200)
  console.error("Logging out user")
  clients[0].logoutToken()
  await waitFor(async () => (await stats()).providers === (count - 1) * 2)
  const other = await clients[1].requestCommand(
    "chat:queue:list",
    { session_id: "session-user-1" },
    2000,
  )
  assert.equal(other.status, "ok")
  for (const session of sessions) session.dispose()
  for (const provider of providers) provider.dispose()
  application.dispose()
  await waitFor(async () => {
    const value = await stats()
    return (
      value.connections === 0 &&
      value.providers === 0 &&
      value.tool_connections === 0
    )
  })
  latencies.sort((a, b) => a - b)
  console.log(
    JSON.stringify(
      {
        users: count,
        providers: count * 2,
        physicalConnections: connected.connections,
        redisConnections: connected.redis_connections,
        toolsP95Ms: latencies[Math.floor(latencies.length * 0.95)],
        elapsedMs: performance.now() - start,
        eventLoopP99Ms: delay.percentile(99) / 1e6,
        assertions:
          "listener isolation, bounded ticket attempts, startup recovery, no-ACK error delivery, identity, SDK history/bootstrap, event/ACK routing, concurrent tools, slow-user isolation, cancellation, reconnect, no replay, cleanup",
      },
      null,
      2,
    ),
  )
} finally {
  delay.disable()
  for (const provider of providers) provider.dispose()
  application.dispose()
  server.kill("SIGTERM")
  await once(server, "exit")
}
