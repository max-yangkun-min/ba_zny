import { randomBytes } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import Database from "better-sqlite3"

import { AgentManager } from "../agent-manager.js"
import { createAskUserQuestionExtension } from "../ask-user-question.js"
import { createPlanModeExtension, type PlanModePhase } from "../plan-mode.js"
import type { AgentSession } from "../pi-shim.js"
import { SkillClient } from "../skill-client.js"
import type { BackgroundTaskInfo, BackgroundTaskStatus } from "../types.js"

export type SessionStatus =
  | "created"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "waiting_for_input"

export interface SessionRecord {
  id: string
  user_id: string
  intent: string
  status: SessionStatus
  created_at: string
  updated_at: string
  plan_summary: string | null
}

export interface SessionManagerOptions {
  workspace: string
  skillClient: SkillClient
  dbPath?: string
}

export interface PromptOptions {
  message: string
  mode?: "planning" | "executing"
}

export interface PromptResult {
  resumedInput: boolean
}

export interface BackgroundTaskSummary {
  id: string
  command: string
  status: "running" | "done" | "failed"
  exit_code?: number | null
  elapsed_seconds: number
  output_lines_count?: number
  output?: string
}

export type SessionManagerEvent =
  | {
      type: "session:status"
      sessionId: string
      status: SessionStatus
      intent?: string
    }
  | {
      type: "session:deleted"
      sessionId: string
    }
  | {
      type: "planning:phase"
      sessionId: string
      phase: PlanModePhase
      taskCount?: number
    }
  | {
      type: "session:input_requested"
      sessionId: string
      questions: unknown[]
    }

interface PendingInput {
  questions: unknown[]
  resolve: (answer: string) => void
}

interface SessionRow {
  id: string
  user_id: string
  intent: string
  status: string
  created_at: string
  updated_at: string
  plan_summary: string | null
}

export class SessionManager {
  readonly workspace: string
  readonly skillClient: SkillClient

  readonly #db: Database.Database
  readonly #agentManagers = new Map<string, AgentManager>()
  readonly #pendingAgentManagers = new Map<string, Promise<AgentManager>>()
  readonly #rootSessions = new Map<string, AgentSession>()
  readonly #runningPromises = new Map<string, Promise<void>>()
  readonly #pendingInputs = new Map<string, PendingInput>()
  readonly #listeners = new Set<(event: SessionManagerEvent) => void>()

  readonly #selectSession: Database.Statement<[string], SessionRow | undefined>
  readonly #selectSessionsForUser: Database.Statement<[string], SessionRow[]>
  readonly #insertSession: Database.Statement<
    [string, string, string, SessionStatus, string, string, string | null]
  >
  readonly #updateSessionStatus: Database.Statement<
    [SessionStatus, string, string | null, string]
  >
  readonly #updateSessionIntent: Database.Statement<[string, string, string]>
  readonly #deleteSessionStmt: Database.Statement<[string]>

  constructor(options: SessionManagerOptions) {
    this.workspace = resolve(options.workspace)
    this.skillClient = options.skillClient
    const dbPath = options.dbPath ?? join(this.workspace, ".pi-server.db")
    mkdirSync(this.workspace, { recursive: true })
    this.#db = new Database(dbPath)
    this.#db.pragma("journal_mode = WAL")
    this.#db.pragma("busy_timeout = 5000")
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'created',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        plan_summary TEXT
      )
    `)

    this.#selectSession = this.#db.prepare(
      "SELECT id, user_id, intent, status, created_at, updated_at, plan_summary FROM sessions WHERE id = ?",
    )
    this.#selectSessionsForUser = this.#db.prepare(
      "SELECT id, user_id, intent, status, created_at, updated_at, plan_summary FROM sessions WHERE user_id = ? ORDER BY created_at DESC",
    )
    this.#insertSession = this.#db.prepare(
      "INSERT INTO sessions (id, user_id, intent, status, created_at, updated_at, plan_summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    this.#updateSessionStatus = this.#db.prepare(
      "UPDATE sessions SET status = ?, updated_at = ?, plan_summary = ? WHERE id = ?",
    )
    this.#updateSessionIntent = this.#db.prepare(
      "UPDATE sessions SET intent = ?, updated_at = ? WHERE id = ?",
    )
    this.#deleteSessionStmt = this.#db.prepare("DELETE FROM sessions WHERE id = ?")
  }

  subscribe(handler: (event: SessionManagerEvent) => void): () => void {
    this.#listeners.add(handler)
    return () => {
      this.#listeners.delete(handler)
    }
  }

  createSession(userId: string, intent = ""): SessionRecord {
    const sessionId = randomBytes(6).toString("hex")
    const now = new Date().toISOString()
    const normalizedIntent = intent.trim()
    this.#insertSession.run(sessionId, userId, normalizedIntent, "created", now, now, null)
    const record = this.getSession(sessionId)
    if (!record) {
      throw new Error(`会话创建失败: ${sessionId}`)
    }
    return record
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.#selectSession.get(sessionId)
    return row ? normalizeSessionRow(row) : undefined
  }

  listSessions(userId: string): SessionRecord[] {
    return (this.#selectSessionsForUser.all(userId) as unknown as SessionRow[]).map(
      normalizeSessionRow,
    )
  }

  validateOwnership(sessionId: string, userId: string): SessionRecord | undefined {
    const session = this.getSession(sessionId)
    if (!session || session.user_id !== userId) {
      return undefined
    }
    return session
  }

  getAgentManager(sessionId: string): AgentManager | undefined {
    return this.#agentManagers.get(sessionId)
  }

  getRootSession(sessionId: string): AgentSession | undefined {
    return this.#rootSessions.get(sessionId)
  }

  getSessionEntries(sessionId: string): unknown[] {
    const session = this.#rootSessions.get(sessionId) as {
      sessionManager?: { getEntries?: () => unknown[] }
    } | undefined
    return session?.sessionManager?.getEntries?.() ?? []
  }

  isRunning(sessionId: string): boolean {
    return this.#runningPromises.has(sessionId)
  }

  isWaitingForInput(sessionId: string): boolean {
    return this.#pendingInputs.has(sessionId)
  }

  setInputCallback(sessionId: string, resolveInput: (answer: string) => void, questions: unknown[]): void {
    this.#pendingInputs.set(sessionId, {
      questions,
      resolve: resolveInput,
    })
    void this.updateSessionStatus(sessionId, "waiting_for_input")
    this.#emit({
      type: "session:input_requested",
      sessionId,
      questions,
    })
  }

  resolveInput(sessionId: string, answer: string): boolean {
    const pending = this.#pendingInputs.get(sessionId)
    if (!pending) {
      return false
    }
    this.#pendingInputs.delete(sessionId)
    void this.updateSessionStatus(sessionId, "running")
    pending.resolve(answer)
    return true
  }

  getPendingQuestions(sessionId: string): unknown[] {
    return this.#pendingInputs.get(sessionId)?.questions ?? []
  }

  async ensureAgentManager(sessionId: string): Promise<AgentManager> {
    const existing = this.#agentManagers.get(sessionId)
    if (existing) {
      return existing
    }

    const pending = this.#pendingAgentManagers.get(sessionId)
    if (pending) {
      return pending
    }

    const managerPromise = this.#createAgentManager(sessionId)
    this.#pendingAgentManagers.set(sessionId, managerPromise)

    try {
      return await managerPromise
    } finally {
      this.#pendingAgentManagers.delete(sessionId)
    }
  }

  async runPrompt(sessionId: string, options: PromptOptions): Promise<PromptResult> {
    if (this.resolveInput(sessionId, options.message)) {
      return { resumedInput: true }
    }

    const session = this.getSession(sessionId)
    if (!session) {
      throw new Error("Session not found")
    }

    const manager = await this.ensureAgentManager(sessionId)
    const rootSession = this.#rootSessions.get(sessionId)
    if (!rootSession) {
      throw new Error(`Root session not found: ${sessionId}`)
    }

    if (this.#runningPromises.has(sessionId)) {
      throw new Error("Session already has an active chat")
    }

    const message = options.message.trim()
    if (!session.intent && message) {
      this.updateSessionIntent(sessionId, previewIntent(message))
    }

    manager.updateInteractPrefix(message)

    const runPromise = this.#executePrompt(sessionId, rootSession, message)
    this.#runningPromises.set(sessionId, runPromise)
    try {
      await runPromise
      return { resumedInput: false }
    } finally {
      this.#runningPromises.delete(sessionId)
    }
  }

  async abortSession(sessionId: string): Promise<boolean> {
    const manager = this.#agentManagers.get(sessionId)
    if (!manager) {
      return false
    }
    try {
      await manager.abortAgent("root")
      await this.updateSessionStatus(sessionId, "interrupted")
      return true
    } catch {
      return false
    }
  }

  deleteSession(sessionId: string): boolean {
    const manager = this.#agentManagers.get(sessionId)
    if (manager) {
      void manager.dispose().catch(() => undefined)
      this.#agentManagers.delete(sessionId)
    }
    this.#pendingAgentManagers.delete(sessionId)
    this.#rootSessions.delete(sessionId)
    this.#runningPromises.delete(sessionId)
    this.#pendingInputs.delete(sessionId)
    const deleted = this.#deleteSessionStmt.run(sessionId).changes > 0
    if (deleted) {
      this.#emit({ type: "session:deleted", sessionId })
    }
    rmSync(join(this.workspace, "sessions", sessionId), { recursive: true, force: true })
    return deleted
  }

  listBackgroundTasks(sessionId: string): BackgroundTaskSummary[] {
    const manager = this.#agentManagers.get(sessionId)
    if (!manager) {
      return []
    }
    return manager.listBackgroundTasks().map((task) => mapBackgroundTask(task))
  }

  async getBackgroundTask(sessionId: string, taskId: string, tail = 100): Promise<BackgroundTaskSummary | null> {
    const manager = this.#agentManagers.get(sessionId)
    if (!manager) {
      return null
    }
    const task = manager.listBackgroundTasks().find((item) => item.id === taskId)
    if (!task) {
      return null
    }
    const output = await manager.checkBackground({ id: taskId, tailLines: tail })
    return {
      ...mapBackgroundTask(task),
      output: [output.stdoutTail, output.stderrTail].filter(Boolean).join("\n"),
    }
  }

  async stopBackgroundTask(
    sessionId: string,
    taskId: string,
  ): Promise<{ message: string; task?: BackgroundTaskSummary | null }> {
    const manager = this.#agentManagers.get(sessionId)
    if (!manager) {
      return { message: "Session not found", task: null }
    }
    const task = manager.listBackgroundTasks().find((item) => item.id === taskId)
    if (!task) {
      return { message: "Task not found", task: null }
    }
    if (!task.pid) {
      return { message: `Task '${taskId}' has no process id`, task: mapBackgroundTask(task) }
    }
    try {
      process.kill(task.pid, "SIGTERM")
      task.status = "aborted"
      task.finishedAt = new Date().toISOString()
      return { message: `Task '${taskId}' stopped`, task: mapBackgroundTask(task) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { message, task: mapBackgroundTask(task) }
    }
  }

  getSessionFileRoot(sessionId: string): string {
    return join(this.workspace, "sessions", sessionId)
  }

  async updateSessionStatus(
    sessionId: string,
    status: SessionStatus,
    planSummary: string | null = null,
  ): Promise<void> {
    const now = new Date().toISOString()
    this.#updateSessionStatus.run(status, now, planSummary, sessionId)
    const updated = this.getSession(sessionId)
    this.#emit({
      type: "session:status",
      sessionId,
      status,
      intent: updated?.intent,
    })
  }

  updateSessionIntent(sessionId: string, intent: string): void {
    const now = new Date().toISOString()
    this.#updateSessionIntent.run(intent, now, sessionId)
    const updated = this.getSession(sessionId)
    if (updated) {
      this.#emit({
        type: "session:status",
        sessionId,
        status: updated.status,
        intent: updated.intent,
      })
    }
  }

  #emit(event: SessionManagerEvent): void {
    for (const listener of this.#listeners) {
      listener(event)
    }
  }

  async #createAgentManager(sessionId: string): Promise<AgentManager> {
    const sessionRecord = this.getSession(sessionId)
    if (!sessionRecord) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    const manager = new AgentManager({
      workspace: join(this.workspace, "sessions"),
      skillClient: this.skillClient,
      sessionId,
      userId: sessionRecord.user_id,
    })

    const rootSession = await manager.createRootSession({
      task: sessionRecord.intent || undefined,
      extensions: [
        createPlanModeExtension({
          workspace: manager.sessionDir,
          sessionDir: manager.sessionDir,
          skillClient: manager.skillClient,
          onPhaseChange: (phase, taskCount) => {
            this.#emit({
              type: "planning:phase",
              sessionId,
              phase,
              taskCount,
            })
          },
        }),
        createAskUserQuestionExtension({
          inputHandler: async (questions) =>
            await new Promise<string[]>((resolve) => {
              this.setInputCallback(
                sessionId,
                (answer) => resolve(Array.from({ length: Math.max(questions.length, 1) }, () => answer)),
                questions,
              )
            }),
        }),
      ],
    })

    this.#agentManagers.set(sessionId, manager)
    this.#rootSessions.set(sessionId, rootSession)
    return manager
  }

  async #executePrompt(sessionId: string, rootSession: AgentSession, message: string): Promise<void> {
    await this.updateSessionStatus(sessionId, "running")

    try {
      await rootSession.prompt(message, { source: "extension" })
      if (!this.isWaitingForInput(sessionId)) {
        await this.updateSessionStatus(sessionId, "completed")
      }
    } catch (error) {
      await this.updateSessionStatus(sessionId, isAbortError(error) ? "interrupted" : "failed")
      throw error
    }
  }
}

function normalizeSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    user_id: row.user_id,
    intent: row.intent,
    status: normalizeSessionStatus(row.status),
    created_at: row.created_at,
    updated_at: row.updated_at,
    plan_summary: row.plan_summary,
  }
}

function normalizeSessionStatus(value: string): SessionStatus {
  if (
    value === "created" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "interrupted" ||
    value === "waiting_for_input"
  ) {
    return value
  }
  return "created"
}

function mapBackgroundTask(task: BackgroundTaskInfo): BackgroundTaskSummary {
  return {
    id: task.id,
    command: [task.command, ...task.args].join(" ").trim(),
    status: normalizeBackgroundStatus(task.status),
    exit_code: task.exitCode,
    elapsed_seconds: elapsedSeconds(task.startedAt, task.finishedAt),
  }
}

function normalizeBackgroundStatus(status: BackgroundTaskStatus): "running" | "done" | "failed" {
  if (status === "running") {
    return "running"
  }
  if (status === "completed" || status === "aborted") {
    return "done"
  }
  return "failed"
}

function elapsedSeconds(startedAt: string, finishedAt?: string): number {
  const start = Date.parse(startedAt)
  const end = finishedAt ? Date.parse(finishedAt) : Date.now()
  return Number.isFinite(start) && Number.isFinite(end)
    ? Math.max(0, Math.round(((end - start) / 1000) * 10) / 10)
    : 0
}

function previewIntent(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 80)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message))
}

export function formatQuestions(questions: unknown[]): string {
  return questions
    .map((question, index) => {
      if (!question || typeof question !== "object") {
        return `问题 ${index + 1}`
      }
      const header =
        typeof (question as { header?: unknown }).header === "string"
          ? (question as { header: string }).header
          : `问题 ${index + 1}`
      const title =
        typeof (question as { question?: unknown }).question === "string"
          ? (question as { question: string }).question
          : header
      const options = Array.isArray((question as { options?: unknown[] }).options)
        ? ((question as { options: unknown[] }).options as unknown[])
        : []
      const lines = options
        .flatMap((option, optionIndex) => {
          if (!option || typeof option !== "object") {
            return []
          }
          const label =
            typeof (option as { label?: unknown }).label === "string"
              ? (option as { label: string }).label
              : `选项 ${optionIndex + 1}`
          const description =
            typeof (option as { description?: unknown }).description === "string"
              ? (option as { description: string }).description
              : ""
          return [`${optionIndex + 1}. ${label}${description ? ` - ${description}` : ""}`]
        })
      return [header, title, ...lines].join("\n")
    })
    .join("\n\n")
}
