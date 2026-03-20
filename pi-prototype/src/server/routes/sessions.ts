import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"

import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import mime from "mime-types"
import YAML from "yaml"

import type { AuthVariables } from "../auth.js"
import { planStepsToTasks } from "../app.js"
import { AuthService, createAuthMiddleware } from "../auth.js"
import { convertMessages } from "../message-converter.js"
import { formatQuestions, type SessionManager } from "../session-manager.js"

export interface SessionRouteOptions {
  authService: AuthService
  sessionManager: SessionManager
}

export function createSessionRoutes(
  options: SessionRouteOptions,
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>()
  const requireAuth = createAuthMiddleware(options.authService)

  router.use("*", requireAuth)

  router.get("/", (c) => {
    const userId = c.get("userId")
    return c.json(options.sessionManager.listSessions(userId).map(stripUserId))
  })

  router.post("/", async (c) => {
    const userId = c.get("userId")
    const body = await c.req.json().catch(() => ({}))
    const intent =
      body && typeof body === "object" && typeof (body as { intent?: unknown }).intent === "string"
        ? (body as { intent: string }).intent
        : ""
    const session = options.sessionManager.createSession(userId, intent)
    return c.json({ session_id: session.id })
  })

  router.get("/:sessionId", (c) => {
    const session = requireOwnedSession(options.sessionManager, c.req.param("sessionId"), c.get("userId"))
    return c.json(stripUserId(session))
  })

  router.delete("/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    return c.json({ deleted: options.sessionManager.deleteSession(sessionId) })
  })

  router.get("/:sessionId/messages", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    await options.sessionManager.ensureAgentManager(sessionId).catch(() => undefined)
    const rootSession = options.sessionManager.getRootSession(sessionId)
    const messages = rootSession?.state?.messages ?? []
    const entries = options.sessionManager.getSessionEntries(sessionId)
    const result = convertMessages(messages, entries)

    const pendingQuestions = options.sessionManager.getPendingQuestions(sessionId)
    if (pendingQuestions.length > 0) {
      result.push({
        role: "assistant",
        content: formatQuestions(pendingQuestions),
        loop_name: "root",
      })
    }

    return c.json(
      result.map((msg) => ({
        ...msg,
        tool_calls: msg.tool_calls?.map((tc) => ({
          id: tc.id,
          function: { name: tc.name, arguments: tc.arguments },
        })),
      })),
    )
  })

  router.get("/:sessionId/tasks", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    const root = options.sessionManager.getSessionFileRoot(sessionId)
    try {
      const content = await readFile(join(root, "plan.yaml"), "utf8")
      const parsed = YAML.parse(content) as unknown
      const rawSteps =
        parsed && typeof parsed === "object" && Array.isArray((parsed as { steps?: unknown }).steps)
          ? (parsed as { steps: unknown[] }).steps
          : []
      return c.json(planStepsToTasks(rawSteps))
    } catch {
      return c.json([])
    }
  })
  router.get("/:sessionId/checkpoints", (c) => c.json([]))

  router.post("/:sessionId/rewind", () => {
    throw new HTTPException(501, { message: "Not implemented" })
  })

  router.get("/:sessionId/background-tasks", (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    return c.json(options.sessionManager.listBackgroundTasks(sessionId))
  })

  router.get("/:sessionId/background-tasks/:taskId", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    const tail = Number(c.req.query("tail") ?? "100")
    const task = await options.sessionManager.getBackgroundTask(
      sessionId,
      c.req.param("taskId"),
      Number.isFinite(tail) ? tail : 100,
    )
    if (!task) {
      throw new HTTPException(404, { message: "Task not found" })
    }
    return c.json(task)
  })

  router.post("/:sessionId/background-tasks/:taskId/stop", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    const result = await options.sessionManager.stopBackgroundTask(sessionId, c.req.param("taskId"))
    if (result.task === null) {
      throw new HTTPException(404, { message: "Task not found" })
    }
    return c.json(result)
  })

  router.get("/:sessionId/ls/*", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    const lsPrefix = `/api/sessions/${sessionId}/ls/`
    const rawPath = decodeURIComponent(
      c.req.path.startsWith(lsPrefix) ? c.req.path.slice(lsPrefix.length) : "",
    )
    const root = options.sessionManager.getSessionFileRoot(sessionId)
    const realRoot = await realpath(root).catch(() => root)
    const resolvedPath = resolve(realRoot, rawPath)
    const rel = relative(realRoot, resolvedPath)
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new HTTPException(403, { message: "Access denied" })
    }

    const realResolved = await realpath(resolvedPath).catch(() => null)
    if (!realResolved) {
      throw new HTTPException(404, { message: "Directory not found" })
    }
    const realRel = relative(realRoot, realResolved)
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      throw new HTTPException(403, { message: "Access denied" })
    }

    const dirStat = await stat(realResolved).catch(() => null)
    if (!dirStat || !dirStat.isDirectory()) {
      throw new HTTPException(404, { message: "Directory not found" })
    }

    const entries = await readdir(realResolved, { withFileTypes: true })
    return c.json(
      entries.map((entry) => ({
        name: entry.name,
        path: rawPath ? `${rawPath}/${entry.name}` : entry.name,
        is_dir: entry.isDirectory(),
      })),
    )
  })

  router.get("/:sessionId/files/*", async (c) => {
    const sessionId = c.req.param("sessionId")
    requireOwnedSession(options.sessionManager, sessionId, c.get("userId"))
    const filePrefix = `/api/sessions/${sessionId}/files/`
    const rawPath = decodeURIComponent(c.req.path.startsWith(filePrefix) ? c.req.path.slice(filePrefix.length) : "")
    const root = options.sessionManager.getSessionFileRoot(sessionId)
    const realRoot = await realpath(root).catch(() => root)
    const resolvedPath = resolve(realRoot, rawPath)
    const rel = relative(realRoot, resolvedPath)
    if (!rawPath || rel.startsWith("..") || isAbsolute(rel)) {
      throw new HTTPException(403, { message: "Access denied" })
    }

    const realResolvedPath = await realpath(resolvedPath).catch(() => null)
    if (!realResolvedPath) {
      throw new HTTPException(404, { message: "File not found" })
    }

    const realRel = relative(realRoot, realResolvedPath)
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      throw new HTTPException(403, { message: "Access denied" })
    }

    const fileStat = await stat(realResolvedPath).catch(() => null)
    if (!fileStat || !fileStat.isFile()) {
      throw new HTTPException(404, { message: "File not found" })
    }

    const buffer = await readFile(realResolvedPath)
    const mediaType = mime.lookup(realResolvedPath) || "application/octet-stream"
    if (typeof mediaType === "string" && (mediaType.startsWith("image/") || mediaType === "application/pdf")) {
      return new Response(buffer, {
        headers: { "content-type": mediaType },
      })
    }

    if (typeof mediaType === "string" && mediaType.startsWith("text/")) {
      return new Response(buffer.toString("utf8"), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      })
    }

    return new Response(buffer, {
      headers: { "content-type": typeof mediaType === "string" ? mediaType : "application/octet-stream" },
    })
  })

  return router
}

function requireOwnedSession(
  sessionManager: SessionManager,
  sessionId: string,
  userId: string,
) {
  const session = sessionManager.getSession(sessionId)
  if (!session) {
    throw new HTTPException(404, { message: "Session not found" })
  }
  if (session.user_id !== userId) {
    throw new HTTPException(403, { message: "Access denied" })
  }
  return session
}

function stripUserId(session: {
  id: string
  intent: string
  status: string
  created_at: string
  updated_at: string
  plan_summary: string | null
}) {
  return {
    id: session.id,
    intent: session.intent,
    status: session.status,
    created_at: session.created_at,
    updated_at: session.updated_at,
    plan_summary: session.plan_summary,
  }
}
