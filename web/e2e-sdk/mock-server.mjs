import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { extname, join } from "node:path"
import { Server as SocketIOServer } from "socket.io"

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
}

export const MOCK_TOKEN = "mock-pat-token"

let sessionCounter = 0
const sessions = new Map()
const authCodes = new Map()

function readBody(req) {
  return new Promise((resolve) => {
    let data = ""
    req.on("data", (chunk) => {
      data += chunk
    })
    req.on("end", () => resolve(data || "{}"))
  })
}

const sampleSessions = new Map()

/**
 * 登记一个样本会话，服务端视角停在第 `frames` 帧之后。
 * @param {object} sample  blade-chat-consistency/v1 样本
 * @param {object} [opts]
 * @param {number} [opts.frames]  服务端已发出的帧数，默认全部
 * @param {(turns: object[]) => object[]} [opts.patchTurns]  改写 /turns 响应里的 turns
 * @param {object} [opts.sessionInfo]  合并进 GET /api/sessions/:id 的字段（如 replay_state）
 * @param {Record<string, object>} [opts.mcpApps]  GET /api/sessions/:id/mcp-apps/:sourceId 的响应
 */
export function seedSampleSession(sample, opts = {}) {
  const previous = sampleSessions.get(sample.session_id)
  sampleSessions.set(sample.session_id, {
    sample,
    cursor: Math.min(opts.frames ?? sample.frames.length, sample.frames.length),
    patchTurns: opts.patchTurns ?? ((turns) => turns),
    sessionInfo: opts.sessionInfo ?? {},
    mcpApps: opts.mcpApps ?? {},
    subscribers: previous?.subscribers ?? new Set(),
  })
  return sample.session_id
}

export function advanceSampleSession(sessionId, target) {
  const entry = sampleSessions.get(sessionId)
  if (!entry) throw new Error(`unknown sample session ${sessionId}`)
  while (entry.cursor < target && entry.cursor < entry.sample.frames.length) {
    const frame = entry.sample.frames[entry.cursor]
    entry.cursor += 1
    for (const socket of entry.subscribers) {
      if (frame.event === "turn:events") socket.emit(frame.event, structuredClone(frame.data), () => undefined)
      else socket.emit(frame.event, structuredClone(frame.data))
    }
  }
}

function sentFrames(entry) {
  return entry.sample.frames.slice(0, entry.cursor)
}

function sampleIsRunning(entry) {
  let running = false
  for (const frame of sentFrames(entry)) {
    if (frame.event === "chat:start") running = true
    if (frame.event === "chat:end") running = false
  }
  return running
}

function sampleStatus(entry) {
  let status = "created"
  for (const frame of sentFrames(entry)) {
    if (frame.event === "chat:start") status = "running"
    if (frame.event === "chat:end") {
      const end = String(frame.data.status ?? "completed")
      status =
        end === "paused" ? "waiting_for_input" : end === "interrupted" || end === "failed" ? end : "completed"
    }
  }
  return status
}

function sampleReplayBuffer(entry) {
  let buffer = []
  for (const frame of sentFrames(entry)) {
    if (frame.event !== "turn:events") continue
    for (const event of frame.data.events ?? []) {
      buffer.push(event)
      if (event.type === "chat:end") buffer = []
    }
  }
  return structuredClone(buffer)
}

function sampleQueue(entry) {
  let latest = { session_id: entry.sample.session_id, revision: 0, paused: false, pause_reason: null, items: [] }
  for (const frame of sentFrames(entry)) {
    if (frame.event === "chat:queue:updated") latest = frame.data
  }
  return { status: "ok", ...structuredClone(latest) }
}

function sampleTurnsResponse(entry, url) {
  let chosen = null
  for (const snapshot of entry.sample.history.snapshots) {
    if (snapshot.from_frames <= entry.cursor) chosen = snapshot
  }
  const base = chosen
    ? structuredClone(chosen.response)
    : { turns: [], next_before: null, current_mode: "executing" }
  const response = { ...base, turns: entry.patchTurns(base.turns) }
  const fromEntryId = url.searchParams.get("from_entry_id")
  if (fromEntryId) {
    const index = response.turns.findIndex((turn) => turn.turn_id === fromEntryId)
    if (index < 0) return { status: 404, body: { detail: "entry_not_found" } }
    return {
      status: 200,
      body: { ...response, turns: response.turns.slice(index), next_before: index > 0 ? fromEntryId : null },
    }
  }
  const before = url.searchParams.get("before")
  if (before) {
    const index = response.turns.findIndex((turn) => turn.turn_id === before)
    return {
      status: 200,
      body: { ...response, turns: index > 0 ? response.turns.slice(0, index) : [], next_before: null },
    }
  }
  return { status: 200, body: response }
}

let turnSeq = Date.now() % 1e9

function textTurn(sessionId, role, text, status = "completed") {
  const seq = ++turnSeq
  return {
    id: `${role}-${seq}-${Math.floor(Math.random() * 1e6)}`,
    sequence: seq,
    turn_id: `t-${seq}`,
    loop_id: "root",
    kind: "message",
    role,
    status,
    blocks: [{ type: "text", content: text }],
    tool_calls: [],
    session_id: sessionId,
  }
}

function corsHeaders(req) {
  return {
    "access-control-allow-origin": req.headers.origin ?? "*",
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "*",
    "access-control-allow-methods": "*",
  }
}

function json(res, body, status = 200, req = null) {
  res.writeHead(status, {
    "content-type": "application/json",
    ...(req ? corsHeaders(req) : { "access-control-allow-origin": "*" }),
  })
  res.end(JSON.stringify(body))
}

function restToken(req, url) {
  const header = req.headers.authorization
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim()
  return url.searchParams.get("token")
}

/**
 * @param {object} opts
 * @param {number} opts.port
 * @param {string} [opts.staticDir]  静态文件根目录（页面 origin 用）
 */
export async function startMockServer({ port, staticDir }) {
  const socketHandshakes = []
  const socketEvents = []
  let socketsBlocked = false

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`)
    const path = url.pathname

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req))
      return res.end()
    }

    if (path === "/__mock/socket-handshakes") {
      return json(res, socketHandshakes, 200, req)
    }
    if (path === "/__mock/socket-events") {
      return json(res, socketEvents, 200, req)
    }

    if (path.startsWith("/api/") && !path.startsWith("/api/auth/sdk/") && restToken(req, url) !== MOCK_TOKEN) {
      return json(res, { detail: "Not authenticated" }, 401, req)
    }

    const sampleMatch = path.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/)
    const sample = sampleMatch ? sampleSessions.get(decodeURIComponent(sampleMatch[1])) : undefined
    if (sample && req.method === "GET") {
      const rest = sampleMatch[2] ?? ""
      if (rest === "") {
        return json(
          res,
          {
            id: sample.sample.session_id,
            status: sampleStatus(sample),
            title: sample.sample.title ?? "sample",
            viewer_role: "owner",
            ...sample.sessionInfo,
          },
          200,
          req,
        )
      }
      if (rest === "/turns") {
        const { status, body } = sampleTurnsResponse(sample, url)
        return json(res, body, status, req)
      }
      const mcpMatch = rest.match(/^\/mcp-apps\/([^/]+)$/)
      if (mcpMatch) {
        const archive = sample.mcpApps[decodeURIComponent(mcpMatch[1])]
        return archive ? json(res, archive, 200, req) : json(res, { detail: "not found" }, 404, req)
      }
    }

    if (path === "/api/sessions" && req.method === "POST") {
      const id = `mock-session-${++sessionCounter}`
      sessions.set(id, { turns: [] })
      return json(res, { session_id: id }, 200, req)
    }
    if (/^\/api\/sessions\/[^/]+\/messages$/.test(path)) {
      const id = path.split("/")[3]
      return json(res, sessions.get(id)?.turns ?? [], 200, req)
    }
    if (/^\/api\/sessions\/[^/]+\/turns$/.test(path) && req.method === "GET") {
      const id = path.split("/")[3]
      return json(
        res,
        { turns: sessions.get(id)?.turns ?? [], next_before: null, current_mode: "executing" },
        200,
        req,
      )
    }
    if (/^\/api\/sessions\/[^/]+\/turn-commands$/.test(path) && req.method === "GET") {
      return json(res, [], 200, req)
    }
    if (/^\/api\/sessions\/[^/]+$/.test(path) && req.method === "GET") {
      const id = path.split("/")[3]
      return json(res, { id, status: "completed", title: "mock", viewer_role: "owner" }, 200, req)
    }
    if (path === "/api/auth/sdk/authorize") {
      const clientOrigin = url.searchParams.get("client_origin")
      const state = url.searchParams.get("state")
      if (!clientOrigin || !state || !(/^https?:\/\//.test(clientOrigin) || clientOrigin === "null")) {
        return json(res, { detail: "invalid_client_origin_or_state" }, 422, req)
      }
      const code = `mock-code-${Math.random().toString(36).slice(2)}-${state.slice(0, 8)}`
      authCodes.set(code, { clientOrigin, state })
      const payload = JSON.stringify({
        type: "blade-agent:sdk-auth",
        version: 1,
        status: "success",
        state,
        code,
      })
      const targetOrigin = clientOrigin === "null" ? "*" : clientOrigin
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      return res.end(`<!doctype html><script>
        window.opener && window.opener.postMessage(${payload}, ${JSON.stringify(targetOrigin)})
        window.setTimeout(() => window.close(), 50)
      </script>`)
    }
    if (path === "/api/auth/sdk/token" && req.method === "POST") {
      const body = JSON.parse(await readBody(req))
      const issued = authCodes.get(body.code)
      if (!issued || issued.state !== body.state || issued.clientOrigin !== body.client_origin) {
        return json(res, { detail: "invalid_or_expired_authorization" }, 400, req)
      }
      authCodes.delete(body.code)
      return json(
        res,
        {
          access_token: MOCK_TOKEN,
          token_type: "Bearer",
          user: { id: "u-e2e", username: "e2e", display_name: "e2e" },
        },
        200,
        req,
      )
    }

    if (staticDir) {
      const rel = path === "/" ? "/index.html" : path
      try {
        const body = await readFile(join(staticDir, rel))
        res.writeHead(200, {
          "content-type": MIME[extname(rel)] ?? "application/octet-stream",
          "access-control-allow-origin": "*",
        })
        return res.end(body)
      } catch {
      }
    }
    json(res, { detail: "not found" }, 404)
  })

  const io = new SocketIOServer(server, { cors: { origin: true, credentials: true } })
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token ?? null
    socketHandshakes.push({ token })
    if (socketsBlocked) return next(new Error("transport unavailable"))
    if (token === MOCK_TOKEN) return next()
    next(new Error("unauthorized"))
  })
  io.on("connection", (socket) => {
    socket.onAny((event, payload) => {
      socketEvents.push({ event, session_id: payload?.session_id ?? null })
    })
    socket.on("session:subscribe", (payload, ack) => {
      const entry = sampleSessions.get(payload?.session_id)
      if (!entry) return ack?.({ ok: true, is_running: false })
      if (payload?.mode === "status") return ack?.({ ok: true, is_running: sampleIsRunning(entry) })
      const replay = sampleReplayBuffer(entry)
      if (replay.length > 0) {
        socket.emit("turn:events", { session_id: entry.sample.session_id, events: replay, replayed: true }, () => undefined)
      }
      entry.subscribers.add(socket)
      socket.once("disconnect", () => entry.subscribers.delete(socket))
      ack?.({ ok: true, is_running: sampleIsRunning(entry) })
    })
    socket.on("session:unsubscribe", (payload) => {
      sampleSessions.get(payload?.session_id)?.subscribers.delete(socket)
    })
    socket.on("chat:queue:list", (payload, ack) => {
      const entry = sampleSessions.get(payload?.session_id)
      if (entry) return ack?.(sampleQueue(entry))
      return ack?.({
        status: "ok",
        session_id: payload?.session_id ?? null,
        revision: 0,
        paused: false,
        pause_reason: null,
        items: [],
      })
    })
    socket.on("chat:stop", (_payload, ack) => ack?.({ ok: true, status: "stopped" }))
    socket.on("chat:queue:request", (payload, ack) => {
      const receipt = sessions.get(payload?.session_id)?.deliveries?.get(payload?.client_request_id)
      ack?.(receipt ?? { status: "not_found" })
    })
    const send = (payload, ack) => {
      const sessionId = payload?.session_id
      const record = sessions.get(sessionId) ?? { turns: [] }
      sessions.set(sessionId, record)
      record.deliveries ??= new Map()
      const requestId = payload?.client_request_id
      const previous = record.deliveries.get(requestId)
      if (previous) return ack?.({ status: "accepted", delivery: previous })
      const executionId = `mock-run-${sessionId}-${record.turns.length}`
      const delivery = { status: "accepted", item_id: requestId, queue_status: "consumed", execution_id: executionId }
      if (requestId) record.deliveries.set(requestId, delivery)
      ack?.({ status: "accepted", delivery })
      const emitRecord = (kind, events) => {
        record.logSeq = (record.logSeq ?? 0) + 1
        socket.emit("turn:events", { session_id: sessionId, events: [
          { type: "log:record", log_seq: record.logSeq, payload: { kind, events } },
        ] })
      }
      const emitSnapshot = (turn) => emitRecord("message", [{ type: "turn:snapshot", payload: { turn } }])
      const message = typeof payload?.message === "string" ? payload.message : "[多模态消息]"

      const userTurn = {
        ...textTurn(sessionId, "user", message),
        blocks: [{ type: "text", content: payload?.message ?? message }],
        client_request_id: payload?.client_request_id ?? null,
      }
      record.turns.push(userTurn)
      emitRecord("run_start", [{ type: "chat:start", payload: { chat_run_id: executionId } }])
      emitSnapshot(userTurn)

      const reply = textTurn(sessionId, "assistant", `echo: ${message}`, "streaming")
      const usesTool = message === "运行 pwd 工具测试"
      if (usesTool) {
        reply.tool_calls = [{
          id: "pwd-tool",
          tool_name: "Bash",
          display_name: "执行 pwd",
          arguments: '{"command":"pwd"}',
          status: "pending",
        }]
      }
      emitSnapshot(reply)
      const done = {
        ...reply,
        status: "completed",
        tool_calls: reply.tool_calls.map((tool) => ({ ...tool, status: "done", result: "/work" })),
      }
      record.turns.push(done)
      setTimeout(() => {
        if (message.includes("bridge")) {
          const bridgeTurn = {
            ...textTurn(sessionId, "assistant", ""),
            blocks: [
              {
                type: "tool_bridge",
                content: { action: "map.highlight", payload: { lng: 116.4, lat: 39.9 } },
              },
            ],
          }
          emitSnapshot(bridgeTurn)
        }
        emitSnapshot(done)
        emitRecord("run_end", [{ type: "chat:end", payload: { chat_run_id: executionId, status: "completed" } }])
      }, usesTool ? 1500 : 50)
    }
    socket.on("chat:append", send)
    socket.on("chat:send", send)
  })

  await new Promise((resolve) => server.listen(port, resolve))
  return {
    blockSockets: () => {
      socketsBlocked = true
      io.disconnectSockets(true)
    },
    unblockSockets: () => {
      socketsBlocked = false
    },
    close: () => new Promise((resolve) => {
      io.close()
      server.close(resolve)
    }),
  }
}
