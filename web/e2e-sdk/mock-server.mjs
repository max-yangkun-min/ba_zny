// 协议级 mock server：实现 SDK 依赖的最小后端契约（会话 REST、
// Socket.IO 流式事件、SDK 弹窗授权），供 Playwright 在无真实后端/LLM 的环境里
// 端到端验证 blade-agent.js。真实后端链路由 Factory V3 人工回归覆盖。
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

// 授权流程（/api/auth/sdk/token）签发的令牌，也是用例预置进 localStorage 的那一个。
export const MOCK_TOKEN = "mock-pat-token"

let sessionCounter = 0
const sessions = new Map() // id -> { turns: [] }
const authCodes = new Map() // code -> { clientOrigin, state }

function readBody(req) {
  return new Promise((resolve) => {
    let data = ""
    req.on("data", (chunk) => {
      data += chunk
    })
    req.on("end", () => resolve(data || "{}"))
  })
}

// ------------------------------------------------------------ 协议样本会话
//
// 契约门禁要在真实渲染出的状态里验证每个 ::part（提问卡、计划、队列、子智能体……），
// 这些状态由 agent-client 的聊天一致性样本
// （packages/agent-client/tests/fixtures/chat-consistency）提供：样本记录的是真实协议
// 帧与 /turns 响应，这里按与那份 FakeServer 相同的规则（对齐 server/bridge.py、
// socketio_*_handlers.py）把「服务端已发到第 N 帧」时的会话暴露给页面：
//   - GET /api/sessions/:id/turns：from_frames ≤ N 的最后一份快照
//   - session:subscribe：先以 replayed=true 重发上一次 chat:end 之后的原始事件，再回 is_running
//   - chat:queue:list：最近一帧 chat:queue:updated
//   - GET /api/sessions/:id：status 按最近的 chat:start / chat:end 推算
// 只有样本里没有的字段（本轮小结、记忆引用、回放状态、MCP 应用）由用例按
// agent-client 的类型定义补在 overrides 里，见 seedSampleSession 的参数说明。
const sampleSessions = new Map() // session_id -> { sample, cursor, patchTurns, sessionInfo, mcpApps, subscribers }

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

/** 服务端继续发帧到第 `target` 帧，已订阅的连接实时收到。 */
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

/** GET /turns：与 Go 实现一致，from_entry_id 找不到回 404。 */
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

// 单调递增：真实后端的 turn_id / sequence 每轮唯一。之前按 Date.now() 取值，同一毫秒内
// 生成的用户轮与回复轮会撞同一个 turn_id，界面按同一轮合并后用户气泡就不见了。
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

// CORS 对齐真实后端行为（FastAPI CORSMiddleware 允许凭据时回显 Origin，而非字面量 *）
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

/**
 * 鉴权对齐真实后端（server/auth_setup.py）：REST 认 `Authorization: Bearer <token>`，
 * 下载类链接认 `?token=`；Socket.IO 握手认 `auth.token`，不对就拒绝连接（客户端收到
 * connect_error）。真实后端还认 cookie，SDK 嵌入走的是令牌，这里不模拟 cookie。
 * 不校验的只有登录本身（/api/auth/sdk/*）和静态文件。
 */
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
  // 每次 Socket.IO 握手带来的 auth.token（含被拒的），供用例断言 SDK 确实带了令牌。
  const socketHandshakes = []
  // 这个后端收到的每个客户端 socket 事件（事件名 + 会话 id），供用例断言消息发到了哪个后端。
  const socketEvents = []
  // 模拟断网：为 true 时断开现有连接并拒绝新握手。
  let socketsBlocked = false

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`)
    const path = url.pathname

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req))
      return res.end()
    }

    // 测试专用观测口，不属于后端契约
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
    // 权威投影分页接口（#2043）：SDK 连接会话时按这个接口水合历史，缺了它
    // 每个走真实连接的用例都会停在"未就绪"。mock 一次给完，没有更早的一页。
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
      // 历史指令重放：mock 不产生指令，返回空列表。
      return json(res, [], 200, req)
    }
    if (/^\/api\/sessions\/[^/]+$/.test(path) && req.method === "GET") {
      const id = path.split("/")[3]
      return json(res, { id, status: "completed", title: "mock", viewer_role: "owner" }, 200, req)
    }
    if (path === "/api/auth/sdk/authorize") {
      // 模拟授权页（对齐真实后端 sdk_auth.py 契约）：校验 client_origin/state，
      // 自动"点许可授权"，把一次性 code 定向 postMessage 回宿主页。
      const clientOrigin = url.searchParams.get("client_origin")
      const state = url.searchParams.get("state")
      // "null" = opaque origin（file:// 本地页面），对齐真实后端契约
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
      authCodes.delete(body.code) // code 一次性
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
        /* fallthrough */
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
    // 服务端 ack 直接传响应对象；客户端 socket.timeout().emit 的回调收到 (err, response)
    socket.on("session:subscribe", (payload, ack) => {
      const entry = sampleSessions.get(payload?.session_id)
      if (!entry) return ack?.({ ok: true, is_running: false })
      if (payload?.mode === "status") return ack?.({ ok: true, is_running: sampleIsRunning(entry) })
      // replay_and_subscribe：先把当前运行的缓冲原样重发给这个连接，再回订阅应答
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
    // 连接时 AgentSession 会拉一次队列快照；不回 ack 就要等满客户端 10s 超时，
    // 用例的 15s 就绪预算会被吃掉。mock 永远是空队列。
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
    socket.on("chat:send", (payload, ack) => {
      const sessionId = payload?.session_id
      const record = sessions.get(sessionId) ?? { turns: [] }
      sessions.set(sessionId, record)
      // 对齐真实后端：受理后回 ack。缺了它 AgentSession.send() 要等满 30 秒超时、
      // 再把乐观消息回滚掉，getChat().send 的返回值也就永远拿不到。
      ack?.({ status: "accepted" })
      const message = typeof payload?.message === "string" ? payload.message : "[多模态消息]"

      // 用户轮按原样回显消息内容（多模态时是内容数组，含文件）与 client_request_id，
      // 与真实后端一致：客户端据此把乐观消息换成服务端确认的那一条。
      const userTurn = {
        ...textTurn(sessionId, "user", message),
        blocks: [{ type: "text", content: payload?.message ?? message }],
        client_request_id: payload?.client_request_id ?? null,
      }
      record.turns.push(userTurn)
      socket.emit("chat:start", { session_id: sessionId })
      socket.emit("turn:start", userTurn)
      socket.emit("turn:end", userTurn)

      const reply = textTurn(sessionId, "assistant", `echo: ${message}`, "streaming")
      socket.emit("turn:start", reply)
      const done = { ...reply, status: "completed" }
      record.turns.push(done)
      // 模拟流式：稍后补一个带 tool_bridge 的收尾（页面协作用例依赖它）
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
          socket.emit("turn:start", bridgeTurn)
          socket.emit("turn:end", bridgeTurn)
        }
        socket.emit("turn:end", done)
        socket.emit("chat:end", { session_id: sessionId, status: "completed" })
      }, 50)
    })
  })

  await new Promise((resolve) => server.listen(port, resolve))
  return {
    /** 模拟断网：断开现有连接并拒绝重连，直到 unblockSockets()。 */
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
