import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"

import bcrypt from "bcryptjs"
import Database from "better-sqlite3"
import type { MiddlewareHandler } from "hono"
import { HTTPException } from "hono/http-exception"
import jwt from "jsonwebtoken"

export interface AuthUser {
  id: string
  username: string
  created_at: string
}

export interface JwtClaims {
  sub: string
  username: string
}

export interface AuthVariables {
  userId: string
  username: string
}

export interface AuthServiceOptions {
  workspace: string
  dbPath?: string
  jwtSecret?: string
}

const JWT_ALGORITHM = "HS256"
const DEFAULT_JWT_SECRET = "agent-dev-secret"

export class AuthService {
  readonly dbPath: string
  readonly jwtSecret: string

  readonly #db: Database.Database
  readonly #insertUser: Database.Statement<[string, string, string, string]>
  readonly #selectUserByUsername: Database.Statement<[string], UserRow | undefined>
  readonly #selectUserById: Database.Statement<[string], Pick<UserRow, "id" | "username" | "created_at"> | undefined>

  constructor(options: AuthServiceOptions) {
    this.dbPath = options.dbPath ?? join(options.workspace, ".pi-server.db")
    this.jwtSecret = options.jwtSecret ?? process.env.JWT_SECRET ?? DEFAULT_JWT_SECRET
    if (this.jwtSecret === DEFAULT_JWT_SECRET) {
      console.warn("[pi-server] JWT secret is using the default development value")
    }
    mkdirSync(dirname(this.dbPath), { recursive: true })
    this.#db = new Database(this.dbPath)
    this.#db.pragma("journal_mode = WAL")
    this.#db.pragma("busy_timeout = 5000")
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `)
    this.#insertUser = this.#db.prepare(
      "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
    )
    this.#selectUserByUsername = this.#db.prepare(
      "SELECT id, username, password_hash, created_at FROM users WHERE username = ?",
    )
    this.#selectUserById = this.#db.prepare(
      "SELECT id, username, created_at FROM users WHERE id = ?",
    )
  }

  async register(username: string, password: string): Promise<AuthUser> {
    const normalized = normalizeCredential(username, "username")
    const secret = normalizeCredential(password, "password")
    const userId = randomBytes(6).toString("hex")
    const now = new Date().toISOString()
    const passwordHash = await bcrypt.hash(secret, 10)

    try {
      this.#insertUser.run(userId, normalized, passwordHash, now)
    } catch (error) {
      if (isSqliteUniqueError(error)) {
        throw new AuthConflictError(`Username '${normalized}' already exists`)
      }
      throw error
    }

    return { id: userId, username: normalized, created_at: now }
  }

  async login(username: string, password: string): Promise<AuthUser | null> {
    const normalized = normalizeCredential(username, "username")
    const secret = normalizeCredential(password, "password")
    const row = this.#selectUserByUsername.get(normalized)
    if (!row) {
      return null
    }
    if (!(await bcrypt.compare(secret, row.password_hash))) {
      return null
    }
    return { id: row.id, username: row.username, created_at: row.created_at }
  }

  getById(userId: string): AuthUser | null {
    const row = this.#selectUserById.get(userId)
    if (!row) {
      return null
    }
    return { id: row.id, username: row.username, created_at: row.created_at }
  }

  createToken(user: Pick<AuthUser, "id" | "username">): string {
    return jwt.sign({ sub: user.id, username: user.username }, this.jwtSecret, {
      algorithm: JWT_ALGORITHM,
    })
  }

  verifyToken(token: string): JwtClaims | null {
    try {
      const payload = jwt.verify(token, this.jwtSecret, {
        algorithms: [JWT_ALGORITHM],
      })
      if (
        typeof payload === "object" &&
        payload !== null &&
        typeof payload.sub === "string" &&
        typeof payload.username === "string"
      ) {
        return { sub: payload.sub, username: payload.username }
      }
      return null
    } catch {
      return null
    }
  }
}

export function createAuthMiddleware(
  authService: AuthService,
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const token = getBearerToken(c.req.header("authorization"))
    if (!token) {
      throw new HTTPException(401, { message: "Unauthorized" })
    }
    const payload = authService.verifyToken(token)
    if (!payload) {
      throw new HTTPException(401, { message: "Unauthorized" })
    }
    c.set("userId", payload.sub)
    c.set("username", payload.username)
    await next()
  }
}

export class AuthConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthConflictError"
  }
}

interface UserRow {
  id: string
  username: string
  password_hash: string
  created_at: string
}

function normalizeCredential(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new HTTPException(400, { message: `Invalid ${field}` })
  }
  return trimmed
}

function getBearerToken(header: string | undefined): string | null {
  if (!header) {
    return null
  }
  const [scheme, token] = header.split(/\s+/, 2)
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return null
  }
  return token
}

function isSqliteUniqueError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message)
}
