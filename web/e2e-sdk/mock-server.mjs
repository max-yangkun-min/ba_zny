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

function textTurn(sessionId, role, text, status = "completed") {
  const seq = Date.now() % 1e9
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
 * @param {object} opts
 * @param {number} opts.port
 * @param {string} [opts.staticDir]  静态文件根目录（页面 origin 用）
 */
export async function startMockServer({ port, staticDir }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`)
    const path = url.pathname

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req))
      return res.end()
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
          access_token: "mock-pat-token",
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
  io.on("connection", (socket) => {
    // 服务端 ack 直接传响应对象；客户端 socket.timeout().emit 的回调收到 (err, response)
    socket.on("session:subscribe", (_payload, ack) => ack?.({ ok: true, is_running: false }))
    socket.on("session:unsubscribe", () => undefined)
    // 连接时 AgentSession 会拉一次队列快照；不回 ack 就要等满客户端 10s 超时，
    // 用例的 15s 就绪预算会被吃掉。mock 永远是空队列。
    socket.on("chat:queue:list", (payload, ack) =>
      ack?.({
        status: "ok",
        session_id: payload?.session_id ?? null,
        revision: 0,
        paused: false,
        pause_reason: null,
        items: [],
      }),
    )
    socket.on("chat:stop", (_payload, ack) => ack?.({ ok: true, status: "stopped" }))
    socket.on("chat:send", (payload) => {
      const sessionId = payload?.session_id
      const record = sessions.get(sessionId) ?? { turns: [] }
      sessions.set(sessionId, record)
      const message = typeof payload?.message === "string" ? payload.message : "[多模态消息]"

      const userTurn = textTurn(sessionId, "user", message)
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
    close: () => new Promise((resolve) => {
      io.close()
      server.close(resolve)
    }),
  }
}
