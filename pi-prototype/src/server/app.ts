import { createServer, type Server as HttpServer } from "node:http"

import { getRequestListener } from "@hono/node-server"
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import type { Socket } from "socket.io"
import { Server as SocketIOServer } from "socket.io"

import { SkillClient } from "../skill-client.js"
import type { AuthVariables } from "./auth.js"
import { AuthService } from "./auth.js"
import { setupBridge, type BridgeHandle } from "./bridge.js"
import { createAuthRoutes } from "./routes/auth.js"
import { createSessionRoutes } from "./routes/sessions.js"
import { createSkillRoutes } from "./routes/skills.js"
import { formatQuestions, SessionManager, type SessionManagerEvent } from "./session-manager.js"

export interface CreateAppOptions {
  workspace: string
  skillClient?: SkillClient
}

export interface AppContext {
  app: Hono<{ Variables: AuthVariables }>
  authService: AuthService
  io: SocketIOServer
  server: HttpServer
  sessionManager: SessionManager
  skillClient: SkillClient
}

export function createApp(options: CreateAppOptions): AppContext {
  const app = new Hono<{ Variables: AuthVariables }>()
  const authService = new AuthService({ workspace: options.workspace })
  const skillClient = options.skillClient ?? new SkillClient()
  const sessionManager = new SessionManager({
    workspace: options.workspace,
    skillClient,
  })
  const server = createServer(getRequestListener(app.fetch))
  const io = new SocketIOServer(server, {
    path: "/socket.io",
    cors: { origin: "*" },
  })
  const bridges = new Map<string, BridgeHandle>()
  const phaseBySession = new Map<string, "planning" | "executing">()

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.text(error.message, error.status)
    }
    console.error("[pi-server] unhandled error", error)
    return c.text("Internal Server Error", 500)
  })

  app.get("/healthz", (c) => c.json({ ok: true }))
  app.route("/api/auth", createAuthRoutes(authService))
  app.route("/api/sessions", createSessionRoutes({ authService, sessionManager }))
  app.route("/api/skills", createSkillRoutes({ authService, skillClient }))

  io.use((socket, next) => {
    const token = readSocketToken(socket)
    if (!token) {
      next(new Error("Unauthorized"))
      return
    }
    const payload = authService.verifyToken(token)
    if (!payload) {
      next(new Error("Unauthorized"))
      return
    }
    socket.data.userId = payload.sub
    socket.data.username = payload.username
    next()
  })

  sessionManager.subscribe((event) => {
    handleSessionManagerEvent({ io, bridges, phaseBySession, event })
  })

  io.on("connection", (socket) => {
    socket.on("session:subscribe", async (data: unknown) => {
      const sessionId = readSessionId(data)
      if (!sessionId) {
        return
      }
      if (!sessionManager.validateOwnership(sessionId, socket.data.userId as string)) {
        void socket.emit("system:error", { message: "Session not found or access denied" })
        return
      }
      await socket.join(sessionId)
    })

    socket.on("session:unsubscribe", async (data: unknown) => {
      const sessionId = readSessionId(data)
      if (!sessionId) {
        return
      }
      await socket.leave(sessionId)
    })

    socket.on("chat:send", (data: unknown) => {
      void handleChatSend({ socket, io, sessionManager, bridges, data })
    })

    socket.on("chat:stop", (data: unknown) => {
      void handleChatStop({ socket, io, sessionManager, data })
    })
  })

  return {
    app,
    authService,
    io,
    server,
    sessionManager,
    skillClient,
  }
}

async function handleChatSend(args: {
  socket: Socket
  io: SocketIOServer
  sessionManager: SessionManager
  bridges: Map<string, BridgeHandle>
  data: unknown
}): Promise<void> {
  const { socket, io, sessionManager, bridges, data } = args
  const sessionId = readSessionId(data)
  const message = readMessage(data)
  const mode = readMode(data)

  if (!sessionId || !message) {
    await socket.emit("system:error", { message: "Missing session_id or message" })
    return
  }

  const userId = socket.data.userId as string
  if (!sessionManager.validateOwnership(sessionId, userId)) {
    await socket.emit("system:error", { message: "Session not found or access denied" })
    return
  }

  try {
    const manager = await sessionManager.ensureAgentManager(sessionId)
    const session = sessionManager.getRootSession(sessionId)
    if (!session) {
      throw new Error("Root session not found")
    }

    if (!bridges.has(sessionId)) {
      bridges.set(
        sessionId,
        setupBridge({
          io,
          manager,
          session,
          sessionId,
        }),
      )
    }

    const result = await sessionManager.runPrompt(sessionId, { message, mode })
    if (!result.resumedInput) {
      await io.to(sessionId).emit("chat:end", { session_id: sessionId })
    }
  } catch (error) {
    if (!isAbortError(error)) {
      await io
        .to(sessionId)
        .emit("system:error", { message: error instanceof Error ? error.message : String(error) })
    }
    await io.to(sessionId).emit("chat:end", { session_id: sessionId })
  }
}

async function handleChatStop(args: {
  socket: Socket
  io: SocketIOServer
  sessionManager: SessionManager
  data: unknown
}): Promise<void> {
  const { socket, io, sessionManager, data } = args
  const sessionId = readSessionId(data)
  if (!sessionId) {
    return
  }
  const userId = socket.data.userId as string
  if (!sessionManager.validateOwnership(sessionId, userId)) {
    await socket.emit("system:error", { message: "Session not found or access denied" })
    return
  }
  await sessionManager.abortSession(sessionId)
  await io.to(sessionId).emit("chat:end", { session_id: sessionId })
}

function handleSessionManagerEvent(args: {
  io: SocketIOServer
  bridges: Map<string, BridgeHandle>
  phaseBySession: Map<string, "planning" | "executing">
  event: SessionManagerEvent
}): void {
  const { io, bridges, phaseBySession, event } = args
  if (event.type === "session:status") {
    void io.to(event.sessionId).emit("session:status", {
      session_id: event.sessionId,
      status: event.status,
      intent: event.intent,
    })
    return
  }

  if (event.type === "planning:phase") {
    if (phaseBySession.get(event.sessionId) === event.phase) {
      return
    }
    phaseBySession.set(event.sessionId, event.phase)
    void io
      .to(event.sessionId)
      .emit(event.phase === "planning" ? "planning:enter" : "planning:exit", {
        session_id: event.sessionId,
    })
    return
  }

  if (event.type === "session:deleted") {
    bridges.get(event.sessionId)?.unsubscribe()
    bridges.delete(event.sessionId)
    phaseBySession.delete(event.sessionId)
    return
  }

  if (event.type === "session:input_requested") {
    void io.to(event.sessionId).emit("llm:response:done", {
      role: "assistant",
      content: formatQuestions(event.questions),
      loop_name: "root",
      session_id: event.sessionId,
    })
    void io.to(event.sessionId).emit("chat:end", { session_id: event.sessionId })
  }
}

function readSocketToken(socket: Socket): string | null {
  const auth = socket.handshake.auth
  if (auth && typeof auth === "object" && typeof (auth as { token?: unknown }).token === "string") {
    return (auth as { token: string }).token
  }
  return null
}

function readSessionId(data: unknown): string | null {
  if (data && typeof data === "object" && typeof (data as { session_id?: unknown }).session_id === "string") {
    return (data as { session_id: string }).session_id
  }
  return null
}

function readMessage(data: unknown): string {
  if (!data || typeof data !== "object") {
    return ""
  }
  return stringifyMessageContent((data as { message?: unknown }).message).trim()
}

function readMode(data: unknown): "planning" | "executing" | undefined {
  if (!data || typeof data !== "object") {
    return undefined
  }
  const mode = (data as { mode?: unknown }).mode
  return mode === "planning" || mode === "executing" ? mode : undefined
}

function stringifyMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content
  }
  if (!Array.isArray(content)) {
    return content == null ? "" : String(content)
  }

  return content
    .flatMap((part) => {
      if (!part || typeof part !== "object") {
        return []
      }
      if (typeof (part as { text?: unknown }).text === "string") {
        return [(part as { text: string }).text]
      }
      if (
        (part as { type?: unknown }).type === "image_url" &&
        (part as { image_url?: { url?: unknown } }).image_url &&
        typeof (part as { image_url: { url?: unknown } }).image_url.url === "string"
      ) {
        return [(part as { image_url: { url: string } }).image_url.url]
      }
      return []
    })
    .join("\n")
}


function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message))
}
