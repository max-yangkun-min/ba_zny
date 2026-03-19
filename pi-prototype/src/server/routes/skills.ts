import { Hono } from "hono"

import type { AuthVariables } from "../auth.js"
import { AuthService, createAuthMiddleware } from "../auth.js"
import { SkillClient } from "../../skill-client.js"

export interface SkillRouteOptions {
  authService: AuthService
  skillClient: SkillClient
}

export function createSkillRoutes(
  options: SkillRouteOptions,
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>()
  const requireAuth = createAuthMiddleware(options.authService)

  router.use("*", requireAuth)

  router.get("/", async (c) => {
    const skills = await options.skillClient.list()
    return c.json(skills)
  })

  router.get("/:name", async (c) => {
    const name = decodeURIComponent(c.req.param("name"))
    const skill = await options.skillClient.getContent(name)
    return c.json(skill)
  })

  return router
}
