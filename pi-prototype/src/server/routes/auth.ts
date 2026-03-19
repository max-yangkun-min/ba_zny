import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"

import type { AuthVariables } from "../auth.js"
import { AuthConflictError, AuthService, createAuthMiddleware } from "../auth.js"

export function createAuthRoutes(authService: AuthService): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>()
  const requireAuth = createAuthMiddleware(authService)

  router.post("/register", async (c) => {
    const body = await readAuthBody(c.req.json.bind(c.req))
    try {
      const user = await authService.register(body.username, body.password)
      return c.json({
        token: authService.createToken(user),
        user: { id: user.id, username: user.username },
      })
    } catch (error) {
      if (error instanceof AuthConflictError) {
        throw new HTTPException(409, { message: error.message })
      }
      throw error
    }
  })

  router.post("/login", async (c) => {
    const body = await readAuthBody(c.req.json.bind(c.req))
    const user = await authService.login(body.username, body.password)
    if (!user) {
      throw new HTTPException(401, { message: "Invalid credentials" })
    }
    return c.json({
      token: authService.createToken(user),
      user: { id: user.id, username: user.username },
    })
  })

  router.get("/me", requireAuth, (c) => {
    const userId = c.get("userId")
    const user = authService.getById(userId)
    if (!user) {
      throw new HTTPException(404, { message: "User not found" })
    }
    return c.json({ id: user.id, username: user.username })
  })

  return router
}

async function readAuthBody(
  readJson: () => Promise<unknown>,
): Promise<{ username: string; password: string }> {
  const body = await readJson().catch(() => null)
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as { username?: unknown }).username !== "string" ||
    typeof (body as { password?: unknown }).password !== "string"
  ) {
    throw new HTTPException(400, { message: "Invalid request body" })
  }
  return {
    username: (body as { username: string }).username,
    password: (body as { password: string }).password,
  }
}
