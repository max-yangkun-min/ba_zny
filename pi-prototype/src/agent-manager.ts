import { randomBytes } from "node:crypto"
import { open, readFile, writeFile } from "node:fs/promises"
import { mkdir } from "node:fs/promises"
import { access } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { spawn } from "node:child_process"
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path"

import type { ToolCallEvent } from "@mariozechner/pi-coding-agent"

import { createCustomTools, mcpToolToDefinition, namespaceToolName } from "./custom-tools.js"
import { downloadSkill, skillsDir } from "./skill-downloader.js"
import { isRecord } from "./utils.js"
import {
  buildInteractPrefix,
  cloneModelForAgent,
  configureHeliconeModel,
  createHeliconeExtension,
  generateSessionId,
} from "./helicone.js"
import { McpClientPool } from "./mcp-client.js"
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  createCodingTools,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionFactory,
  type Model,
  type ToolDefinition,
} from "./pi-shim.js"
import { formatChildUserMessage, makeChildAgentPrompt, makeRootAgentPrompt } from "./prompts.js"
import { createMemoryInjectionExtension } from "./memory.js"
import { SkillClient } from "./skill-client.js"
import type {
  AgentInfo,
  AggregatedStats,
  BackgroundTaskCheckOptions,
  BackgroundTaskCheckResult,
  BackgroundTaskInfo,
  BackgroundTaskStartOptions,
  BackgroundTaskStatus,
  CreateChildAgentOptions,
  CreateRootAgentOptions,
} from "./types.js"

interface AgentManagerOptions {
  workspace?: string
  userId?: string
  model?: Model<any>
  skillClient?: SkillClient
  mcpClientPool?: McpClientPool
}

interface CreateRootSessionOptions {
  task?: string
  abortSignal?: AbortSignal
  extensions?: ExtensionFactory[]
}

type DynamicToolRegistrar = (tool: ToolDefinition) => Promise<void> | void

interface AgentRecord extends AgentInfo {
  session: AgentSession
  controller: AbortController
  runPromise?: Promise<void>
  baseToolNames: string[]
  registeredTools: Map<string, ToolDefinition>
  registerTool?: DynamicToolRegistrar
}

interface ToolExecutionEndEvent {
  type: "tool_execution_end"
  toolCallId: string
  toolName: string
  result: unknown
  isError: boolean
}

export type ActivityEventType =
  | "agent:start"
  | "agent:tool_call"
  | "agent:tool_result"
  | "agent:end"

export interface ActivityEvent {
  type: ActivityEventType
  agentId: string
  timestamp: number
  task?: string
  toolCallId?: string
  toolName?: string
  toolArgs?: string
  resultSummary?: string
  isError?: boolean
  status?: "completed" | "failed" | "aborted"
  error?: string
}

export type ActivityHandler = (event: ActivityEvent) => void

function createToolBridgeExtension(
  onReady: (registrar: DynamicToolRegistrar) => void,
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    onReady((tool) => pi.registerTool(tool))
  }
}

export class AgentManager {
  readonly workspace: string
  readonly sessionDir: string
  readonly userId: string
  readonly model: Model<any> | undefined
  readonly skillClient: SkillClient
  readonly mcpClientPool: McpClientPool
  readonly sessionId: string
  readonly heliconeEnabled: boolean

  #agents = new Map<string, AgentRecord>()
  #backgroundTasks = new Map<string, BackgroundTaskInfo>()
  #activityHandlers = new Set<ActivityHandler>()
  #childAgentCounter = 0
  #interactCounter = 0
  #currentInteractPrefix = "/init"

  constructor(options: AgentManagerOptions = {}) {
    this.workspace = resolve(options.workspace ?? join(process.cwd(), "workspace"))
    this.userId = options.userId ?? "default_user"
    this.skillClient = options.skillClient ?? new SkillClient()
    this.mcpClientPool = options.mcpClientPool ?? new McpClientPool()
    this.sessionId = generateSessionId()
    this.sessionDir = join(this.workspace, this.sessionId)

    // Clone model to avoid mutating the shared registry object
    const original = options.model
    if (original && typeof original === "object") {
      this.model = { ...original } as Model<any>
    } else {
      this.model = original
    }

    // Configure Helicone proxy on the cloned model
    this.heliconeEnabled = this.model
      ? configureHeliconeModel(this.model, process.env.HELICONE_API_KEY, this.sessionId)
      : false
  }

  /**
   * Update the interact prefix for subsequent LLM calls.
   * Call this before each new prompt() in interactive mode so that
   * Helicone session paths reflect distinct user interactions.
   */
  updateInteractPrefix(message: string): void {
    this.#currentInteractPrefix = buildInteractPrefix(this.#interactCounter, message)
    this.#interactCounter += 1
  }

  onActivity(handler: ActivityHandler): () => void {
    this.#activityHandlers.add(handler)
    return () => {
      this.#activityHandlers.delete(handler)
    }
  }

  emitActivity(event: ActivityEvent): void {
    for (const handler of this.#activityHandlers) {
      try {
        handler(event)
      } catch (error) {
        console.error("[activity-feed] handler error:", error)
      }
    }
  }

  async createRootSession(options: CreateRootSessionOptions = {}): Promise<AgentSession> {
    const existing = this.#agents.get("root")
    if (existing) {
      if (options.task && !existing.task) {
        existing.task = options.task
      }
      return existing.session
    }

    await this.#prepareRootWorkspace(this.sessionDir)

    // Pre-set interact prefix so the Helicone extension captures it on the
    // first agent_start. For interactive mode (task is undefined), the
    // createInteractPrefixExtension in index.ts updates it per prompt.
    if (options.task) {
      this.updateInteractPrefix(options.task)
    }

    const agent = await this.#createAgentRecord({
      id: "root",
      parentId: null,
      skillId: null,
      task: options.task ?? "",
      workDir: this.sessionDir,
      systemPrompt: makeRootAgentPrompt(this.sessionDir, this.#memoryDir()),
      abortSignal: options.abortSignal,
      isChild: false,
      extensions: options.extensions ?? [],
    })


    return agent.session
  }

  async createRootAgent(options: CreateRootAgentOptions): Promise<AgentInfo> {
    await this.createRootSession({
      task: options.task,
      abortSignal: options.abortSignal,
    })
    const agent = this.#agents.get("root")
    if (!agent) {
      throw new Error("根智能体初始化失败")
    }

    if (!agent.runPromise) {
      agent.task = options.task
      agent.runPromise = this.#runAgent(agent, options.task, {
        abortSignal: options.abortSignal,
        ensureResultFile: false,
      })
    }

    return snapshotAgent(agent)
  }

  async createChildAgent(options: CreateChildAgentOptions): Promise<AgentInfo> {
    const parent = this.#agents.get(options.parentId)
    if (!parent) {
      throw new Error(`未找到父智能体: ${options.parentId}`)
    }

    this.#childAgentCounter += 1
    const skill = await this.skillClient.getContent(options.skillId)
    const agentId = generateAgentId(this.#childAgentCounter, skill.name || skill.id)
    const workDir = this.#resolveChildWorkDir(options.outputDir ?? agentId)
    const userMessage = formatChildUserMessage(options.task)

    await this.#prepareChildWorkspace(workDir)

    // 使用共享状态传递预加载结果给 extension（extension 在 session 创建时注册，
    // 但 before_agent_start 回调在 #runAgent 时才触发，此时预加载已完成）
    const preloadState: PreloadState = { toolNames: [] }

    const agent = await this.#createAgentRecord({
      id: agentId,
      parentId: parent.id,
      skillId: skill.id,
      task: options.task,
      workDir,
      systemPrompt: makeChildAgentPrompt(workDir),
      abortSignal: options.abortSignal,
      isChild: true,
      extensions: [
        createChildPromptExtension(skill.name || skill.id, skill.id, preloadState),
      ],
    })

    // 预加载 + 运行打包为一个 promise，非阻塞模式下不等待
    agent.runPromise = (async () => {
      // 自动预注册 MCP 工具，子智能体启动时即可使用
      preloadState.toolNames = await this.#preloadSkillTools(agent, skill, options.abortSignal)

      if (preloadState.toolNames.length > 0) {
        console.log(
          `[agent-manager] 子智能体 ${agentId} 预加载了 ${preloadState.toolNames.length} 个 MCP 工具: ${preloadState.toolNames.join(", ")}`,
        )
      }

      await this.#runAgent(agent, userMessage, {
        abortSignal: options.abortSignal,
        ensureResultFile: true,
      })
    })()

    if (options.blocking !== false) {
      await agent.runPromise
    }

    return snapshotAgent(agent)
  }

  getAggregatedStats(): AggregatedStats {
    const agents: AggregatedStats["agents"] = []
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 }

    for (const agent of this.#agents.values()) {
      const stats = agent.session.getSessionStats()
      agents.push({
        id: agent.id,
        status: agent.status,
        tokens: { ...stats.tokens },
        cost: stats.cost,
      })
      totals.input += stats.tokens.input
      totals.output += stats.tokens.output
      totals.cacheRead += stats.tokens.cacheRead
      totals.cacheWrite += stats.tokens.cacheWrite
      totals.totalTokens += stats.tokens.total
      totals.cost += stats.cost
    }

    agents.sort((a, b) => (a.id === "root" ? -1 : b.id === "root" ? 1 : a.id.localeCompare(b.id)))
    return { agents, totals }
  }

  listAgents(): AgentInfo[] {
    return [...this.#agents.values()]
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map((agent) => snapshotAgent(agent))
  }

  listBackgroundTasks(): BackgroundTaskInfo[] {
    return [...this.#backgroundTasks.values()].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt),
    )
  }

  resolveAgentIdByWorkDir(workDir: string): string | undefined {
    const resolvedWorkDir = resolve(workDir)
    for (const agent of this.#agents.values()) {
      if (resolve(agent.workDir) === resolvedWorkDir) {
        return agent.id
      }
    }
    return undefined
  }

  async abortAgent(agentId: string): Promise<void> {
    const agent = this.#agents.get(agentId)
    if (!agent) {
      throw new Error(`未找到智能体: ${agentId}`)
    }

    // Recursively abort child agents first
    const children = [...this.#agents.values()].filter((a) => a.parentId === agentId)
    await Promise.allSettled(children.map((child) => this.abortAgent(child.id)))

    if (!agent.controller.signal.aborted) {
      agent.controller.abort(new Error(`Agent aborted: ${agentId}`))
    }

    await agent.session.abort()
    agent.status = "aborted"
    agent.finishedAt = new Date().toISOString()
  }

  async registerLoadedSkillTools(
    agentId: string,
    skillId: string,
    tools: unknown[],
  ): Promise<string[]> {
    const agent = this.#agents.get(agentId)
    if (!agent) {
      throw new Error(`未找到智能体: ${agentId}`)
    }

    const toolDefinitions = tools.filter(isToolDefinition)
    if (toolDefinitions.length > 0 && !agent.registerTool) {
      throw new Error(`智能体 ${agentId} 的工具桥接未就绪`)
    }

    for (const tool of toolDefinitions) {
      if (agent.registeredTools.has(tool.name)) {
        continue
      }
      await agent.registerTool?.(tool)
      agent.registeredTools.set(tool.name, tool)
    }

    if (!agent.loadedSkillIds.includes(skillId)) {
      agent.loadedSkillIds.push(skillId)
    }
    agent.loadedToolNames = [...agent.registeredTools.keys()].filter(
      (toolName) => !agent.baseToolNames.includes(toolName),
    )

    return agent.session.getActiveToolNames()
  }

  async startBackground(options: BackgroundTaskStartOptions): Promise<BackgroundTaskInfo> {
    const taskId = `bg_${Date.now().toString(36)}_${randomBytes(2).toString("hex")}`
    const taskDir = join(this.sessionDir, ".background", taskId)
    const cwd = this.#resolveWorkspacePath(options.cwd ?? ".", "后台任务工作目录越界")
    const stdoutPath = join(taskDir, "stdout.log")
    const stderrPath = join(taskDir, "stderr.log")

    await mkdir(taskDir, { recursive: true })
    const [stdoutHandle, stderrHandle] = await Promise.all([
      open(stdoutPath, "a"),
      open(stderrPath, "a"),
    ])

    const now = new Date().toISOString()
    const task: BackgroundTaskInfo = {
      id: taskId,
      command: options.command,
      args: options.args ?? [],
      cwd,
      stdoutPath,
      stderrPath,
      status: "running",
      createdAt: now,
      startedAt: now,
    }

    const child = spawn(options.command, options.args ?? [], {
      cwd,
      env: {
        ...process.env,
        ...(options.env ?? {}),
      },
      stdio: ["ignore", stdoutHandle.fd, stderrHandle.fd],
    })

    task.pid = child.pid
    this.#backgroundTasks.set(task.id, task)

    const finalize = async (status: BackgroundTaskStatus, exitCode?: number | null, signal?: NodeJS.Signals | null) => {
      const current = this.#backgroundTasks.get(task.id)
      if (!current) {
        return
      }
      current.status = status
      current.exitCode = exitCode
      current.signal = signal
      current.finishedAt = new Date().toISOString()
      await Promise.allSettled([stdoutHandle.close(), stderrHandle.close()])
    }

    child.on("error", async () => {
      await finalize("failed", null, null)
    })

    child.on("exit", async (exitCode, signal) => {
      const status =
        signal === "SIGTERM" || signal === "SIGINT"
          ? "aborted"
          : exitCode === 0
            ? "completed"
            : "failed"
      await finalize(status, exitCode, signal)
    })

    return { ...task }
  }

  async checkBackground(options: BackgroundTaskCheckOptions): Promise<BackgroundTaskCheckResult> {
    const task = this.#backgroundTasks.get(options.id)
    if (!task) {
      throw new Error(`未找到后台任务: ${options.id}`)
    }

    const tailLines = options.tailLines ?? 100
    const [stdoutTail, stderrTail] = await Promise.all([
      readLogTail(task.stdoutPath, tailLines),
      readLogTail(task.stderrPath, tailLines),
    ])

    return {
      task: { ...task },
      stdoutTail,
      stderrTail,
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.#agents.values()].map(async (agent) => {
        if (!agent.controller.signal.aborted) {
          agent.controller.abort(new Error(`Disposing agent ${agent.id}`))
        }
        await agent.session.abort().catch(() => undefined)
      }),
    )

    await this.mcpClientPool.closeAll()
  }

  async #createAgentRecord(input: {
    id: string
    parentId: string | null
    skillId: string | null
    task: string
    workDir: string
    systemPrompt: string
    abortSignal?: AbortSignal
    isChild: boolean
    extensions: ExtensionFactory[]
  }): Promise<AgentRecord> {
    const codingTools = createCodingTools(input.workDir)
    const customTools = createCustomTools({
      agentManager: this,
      skillClient: this.skillClient,
      downloadSkill: async (skillId: string) => downloadSkill(this.skillClient, this.sessionDir, skillId),
      mcpClientPool: this.mcpClientPool,
    })
    const sessionExtensions: ExtensionFactory[] = []
    let capturedRegistrar: DynamicToolRegistrar | undefined

    if (!input.isChild) {
      sessionExtensions.push(createMemoryInjectionExtension(this.#memoryDir()))
    }
    if (input.isChild) {
      sessionExtensions.push(createChildAgentExtension(input.workDir))
      sessionExtensions.push(createActivityCaptureExtension(input.id, this))
    }
    sessionExtensions.push(
      createToolBridgeExtension((registrar) => {
        capturedRegistrar = registrar
      }),
    )
    sessionExtensions.push(...input.extensions)
    // Each agent gets its own model clone so concurrent agents don't clobber
    // each other's Helicone-Session-Path header.
    const agentModel = this.heliconeEnabled && this.model
      ? cloneModelForAgent(this.model)
      : this.model

    if (this.heliconeEnabled && agentModel) {
      sessionExtensions.push(
        createHeliconeExtension(agentModel, input.id, () => this.#currentInteractPrefix),
      )
    }

    const allTools = [...codingTools, ...customTools]
    const controller = new AbortController()
    if (input.abortSignal) {
      forwardAbort(input.abortSignal, controller)
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd: input.workDir,
      systemPrompt: input.systemPrompt,
      extensionFactories: sessionExtensions,
      additionalSkillPaths: [skillsDir(this.sessionDir)],
      noSkills: true,
      noExtensions: true,
      agentsFilesOverride: () => ({ agentsFiles: [] }),
    })
    await resourceLoader.reload()

    const { session } = await createAgentSession({
      cwd: input.workDir,
      model: agentModel,
      tools: codingTools,
      customTools,
      resourceLoader,
      sessionManager: SessionManager.create(input.workDir, join(input.workDir, ".sessions")),
    })

    const record: AgentRecord = {
      id: input.id,
      session,
      controller,
      parentId: input.parentId,
      skillId: input.skillId,
      task: input.task,
      workDir: input.workDir,
      status: "idle",
      createdAt: new Date().toISOString(),
      heliconeSessionId: this.sessionId,
      loadedSkillIds: [],
      loadedToolNames: [],
      baseToolNames: [...new Set(session.getActiveToolNames())],
      registeredTools: new Map<string, ToolDefinition>(allTools.map((tool) => [tool.name, tool])),
      registerTool: capturedRegistrar,
    }

    this.#agents.set(record.id, record)
    return record
  }

  async #runAgent(
    agent: AgentRecord,
    prompt: string,
    options: {
      abortSignal?: AbortSignal
      ensureResultFile: boolean
    },
  ): Promise<void> {
    agent.status = "running"
    agent.startedAt = new Date().toISOString()
    agent.error = undefined

    this.emitActivity({
      type: "agent:start",
      agentId: agent.id,
      timestamp: Date.now(),
      task: agent.task,
    })

    const signal = combineAbortSignals(agent.controller.signal, options.abortSignal)
    const abortHandler = () => {
      void agent.session.abort().catch(() => undefined)
    }
    signal?.addEventListener("abort", abortHandler, { once: true })

    try {
      signal?.throwIfAborted?.()
      await agent.session.prompt(prompt, { source: "extension" })

      agent.status = "completed"
      if (options.ensureResultFile) {
        await ensureResultFile(agent.workDir, extractRunOutput(agent.session))
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        agent.status = "aborted"
      } else {
        agent.status = "failed"
        agent.error = error instanceof Error ? error.message : String(error)
      }

      await writeStructuredError(agent.workDir, error)
    } finally {
      signal?.removeEventListener("abort", abortHandler)
      agent.finishedAt = new Date().toISOString()
      if (agent.id !== "root") {
        this.emitActivity({
          type: "agent:end",
          agentId: agent.id,
          timestamp: Date.now(),
          status: normalizeActivityStatus(agent.status),
          error: agent.error,
        })
      }
    }
  }

  async #prepareRootWorkspace(workDir: string): Promise<void> {
    await mkdir(workDir, { recursive: true })
    await Promise.all([
      mkdir(this.#memoryDir(), { recursive: true }),
      mkdir(skillsDir(this.sessionDir), { recursive: true }),
    ])
  }

  async #prepareChildWorkspace(workDir: string): Promise<void> {
    await mkdir(workDir, { recursive: true })
    await mkdir(join(workDir, "artifacts"), { recursive: true })
    await Promise.all([
      ensureFile(
        join(workDir, "task_plan.md"),
        "# Task Plan\n\n## 任务目标\n\n## 子任务\n\n- [ ] \n",
      ),
      ensureFile(
        join(workDir, "progress.md"),
        "# Progress\n\n## 当前状态\n- 已完成: \n- 进行中: \n- 待开始: \n\n## 最近更新\n",
      ),
      ensureFile(join(workDir, "findings.md"), "# Findings\n\n"),
    ])
  }

  #resolveChildWorkDir(outputDir: string): string {
    return this.#resolveWorkspacePath(outputDir, "子智能体输出目录越界")
  }

  #resolveWorkspacePath(inputPath: string, errorPrefix: string): string {
    if (inputPath === "." || inputPath === "./") {
      throw new Error(`${errorPrefix}: 不允许使用 workspace 根目录 "${inputPath}"`)
    }
    const normalizedPath = isAbsolute(inputPath) ? basename(inputPath) : normalize(inputPath)
    const resolved = resolve(this.sessionDir, normalizedPath)
    const rel = relative(this.sessionDir, resolved)
    if (rel.startsWith("..") || rel === "") {
      throw new Error(`${errorPrefix}: ${inputPath}`)
    }
    return resolved
  }

  async #preloadSkillTools(
    agent: AgentRecord,
    skill: { id: string; dirName: string; hasMcpTools: boolean },
    abortSignal?: AbortSignal,
  ): Promise<string[]> {
    try {
      const mcpTools = await rejectAfterMs(
        this.mcpClientPool.listTools(skill.dirName),
        10_000,
        "MCP 工具预加载超时",
        abortSignal,
      )

      if (mcpTools.length === 0) {
        return []
      }

      const wrappedTools = mcpTools.map((tool) =>
        mcpToolToDefinition(skill.dirName, tool, this.mcpClientPool),
      )
      await this.registerLoadedSkillTools(agent.id, skill.id, wrappedTools)
      return mcpTools.map((tool) => namespaceToolName(skill.dirName, tool.name))
    } catch (error) {
      // 从缓存中移除连接（覆盖超时和连接后 listTools 失败两种场景），
      // 确保后续 load_skill 能发起全新连接而非复用坏连接
      this.mcpClientPool.evict(skill.dirName)
      // hasMcpTools=true 时记录警告；hasMcpTools=false 时静默跳过（与 load_skill 兜底语义一致）
      if (skill.hasMcpTools) {
        console.warn(
          `[agent-manager] 子智能体 ${agent.id} 预加载 MCP 工具失败，子智能体仍可通过 load_skill 手动加载:`,
          error instanceof Error ? error.message : error,
        )
      }
      return []
    }
  }

  #memoryDir(): string {
    return join(this.workspace, ".blade", "memory", this.userId)
  }
}

interface PreloadState {
  toolNames: string[]
}

/**
 * 子智能体 prompt 清理与技能上下文注入 extension。
 * 1. 从 systemPrompt 中移除 `# Project Context` 部分（阻止 AGENTS.md 注入）
 * 2. 在 systemPrompt 末尾追加技能上下文信息（基于实际预加载结果）
 */
function createChildPromptExtension(
  skillName: string,
  skillId: string,
  preloadState: PreloadState,
): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", async (event: { systemPrompt: string }) => {
      let systemPrompt = event.systemPrompt

      // 移除 # Project Context 部分，保留其后的 Current date/cwd 元数据
      systemPrompt = stripProjectContext(systemPrompt)

      // 基于实际预加载结果决定提示内容
      const loaded = preloadState.toolNames
      let toolHint: string
      if (loaded.length > 0) {
        toolHint = `该技能的 ${loaded.length} 个 MCP 工具已预加载到你的工具列表中，你可以直接调用：${loaded.join(", ")}。`
      } else {
        toolHint = "该技能的 MCP 工具未预加载。你可以尝试调用 load_skill 手动加载。"
      }

      // 转义 skillName/skillId 中的 markdown 标题标记和控制字符
      const safeName = sanitizePromptValue(skillName)
      const safeId = sanitizePromptValue(skillId)

      systemPrompt += `\n\n## 技能上下文
- 技能名称: ${safeName}
- 技能 ID: ${safeId}
- ${toolHint}
- 如需获取技能的完整文档，可调用 get_skill_content("${safeId}")。`

      return { systemPrompt }
    })
  }
}

export function stripProjectContext(systemPrompt: string): string {
  const marker = "\n# Project Context\n"
  const start = systemPrompt.indexOf(marker)
  if (start === -1) {
    return systemPrompt
  }

  // Current date/cwd 始终由 pi-mono 追加在 prompt 最末尾，用最后一次出现定位
  const tail = systemPrompt.lastIndexOf("\nCurrent date:")
  if (tail !== -1 && tail > start) {
    return systemPrompt.slice(0, start) + systemPrompt.slice(tail)
  }

  return systemPrompt.slice(0, start)
}

export function sanitizePromptValue(value: string): string {
  return value
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "") // 控制字符（保留 \n=0x0a）
    .replace(/^#+\s*/gm, "") // 仅行首的 markdown 标题标记
    .replace(/[<>]/g, "") // 防止伪造 XML/HTML 标签的 prompt injection
    .replace(/\n/g, " ") // 换行转空格，防止多行注入
    .trim()
}

function createChildAgentExtension(workDir: string): ExtensionFactory {
  return (pi) => {
    let reminderQueued = false

    pi.on("turn_end", async (event) => {
      const wroteProgress = extractToolResults(event).some(
        (toolResult) =>
          !toolResult.isError &&
          isWriteTool(toolResult.name) &&
          toolResultTargetsFile(toolResult.contentText, "progress.md"),
      )

      if (wroteProgress) {
        reminderQueued = false
        return
      }

      if (reminderQueued) return

      reminderQueued = true
      pi.sendMessage(
        {
          customType: "progress_reminder",
          content:
            "<system-reminder>\n如果 progress.md 已反映当前进度，请忽略此提醒。否则请在方便时更新 progress.md。\n</system-reminder>",
          display: false,
        },
        { deliverAs: "followUp" },
      )
    })

    pi.on("agent_end", async () => {
      const [hasResult, hasError] = await Promise.all([
        fileExists(join(workDir, "result.md")),
        fileExists(join(workDir, "error.json")),
      ])

      if (!hasResult && !hasError) {
        pi.sendMessage(
          {
            customType: "result_recovery",
            content:
              "<system-reminder>\n任务即将结束但尚未写入 result.md。请立即写入 result.md 总结任务成果，然后结束。\n</system-reminder>",
            display: false,
          },
          { deliverAs: "followUp" },
        )
      }
    })
  }
}

function createActivityCaptureExtension(agentId: string, manager: AgentManager): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event: ToolCallEvent) => {
      manager.emitActivity({
        type: "agent:tool_call",
        agentId,
        timestamp: Date.now(),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        toolArgs: truncateArgs(event.input, 100),
      })
    })

    pi.on("tool_execution_end", async (event: ToolExecutionEndEvent) => {
      manager.emitActivity({
        type: "agent:tool_result",
        agentId,
        timestamp: Date.now(),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        resultSummary: truncateResult(event.result, 120),
        isError: event.isError,
      })
    })
  }
}

function snapshotAgent(agent: AgentRecord): AgentInfo {
  return {
    id: agent.id,
    parentId: agent.parentId,
    skillId: agent.skillId,
    task: agent.task,
    workDir: agent.workDir,
    status: agent.status,
    createdAt: agent.createdAt,
    startedAt: agent.startedAt,
    finishedAt: agent.finishedAt,
    error: agent.error,
    heliconeSessionId: agent.heliconeSessionId,
    loadedSkillIds: [...agent.loadedSkillIds],
    loadedToolNames: [...agent.loadedToolNames],
  }
}

function extractRunOutput(session: AgentSession): string | undefined {
  const lastMessage = [...session.state.messages].reverse().find((message) => {
    return message.role === "assistant"
  })
  if (!lastMessage || !Array.isArray(lastMessage.content)) {
    return undefined
  }

  const text = (lastMessage.content as unknown[])
    .filter((block: unknown): block is { type: "text"; text: string } => {
      return (
        isRecord(block) &&
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.length > 0
      )
    })
    .map((block: { type: "text"; text: string }) => block.text)
    .join("\n")

  return text.length > 0 ? text : undefined
}

async function ensureResultFile(workDir: string, output?: string): Promise<void> {
  const resultPath = join(workDir, "result.md")
  const errorPath = join(workDir, "error.json")
  const [hasResult, hasError] = await Promise.all([fileExists(resultPath), fileExists(errorPath)])
  if (hasResult || hasError) {
    return
  }

  const content = output ? `# Result\n\n${output}\n` : "# Result\n\n任务已完成，但未生成结构化结果。\n"
  await writeFile(resultPath, content, "utf8")
}

async function writeStructuredError(workDir: string, error: unknown): Promise<void> {
  const path = join(workDir, "error.json")
  const payload = {
    type: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
    context: "Agent execution failed",
    timestamp: new Date().toISOString(),
    recoverable: false,
  }
  await writeFile(path, JSON.stringify(payload, null, 2), "utf8")
}

async function ensureFile(path: string, content: string): Promise<void> {
  if (await fileExists(path)) {
    return
  }
  await writeFile(path, content, "utf8")
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

async function readLogTail(path: string, tailLines: number): Promise<string> {
  try {
    const targetLines = Math.max(tailLines, 1)
    const handle = await open(path, "r")

    try {
      const { size } = await handle.stat()
      if (size === 0) {
        return ""
      }

      const chunkSize = 8192
      let offset = size
      let content = ""
      let newlineCount = 0

      while (offset > 0 && newlineCount <= targetLines) {
        const readSize = Math.min(chunkSize, offset)
        offset -= readSize

        const buffer = Buffer.alloc(readSize)
        const { bytesRead } = await handle.read(buffer, 0, readSize, offset)
        if (bytesRead <= 0) {
          break
        }

        content = buffer.toString("utf8", 0, bytesRead) + content
        newlineCount = countNewlines(content)
      }

      return content.split(/\r?\n/).slice(-targetLines).join("\n")
    } finally {
      await handle.close()
    }
  } catch {
    return ""
  }
}

function generateAgentId(index: number, skillName: string): string {
  const prefix = String(index).padStart(2, "0")
  const suffix = randomBytes(2).toString("hex")
  const shortName = skillName
    .split("/")
    .pop()
    ?.replace(/^_+/, "")
    .replace(/[^\p{L}\p{N}_-]+/gu, "")
    .slice(0, 10)

  return `${prefix}_${shortName || "agent"}_${suffix}`
}

function extractToolResults(event: unknown): Array<{
  name: string
  isError: boolean
  contentText: string
}> {
  if (!isRecord(event)) {
    return []
  }

  const rawToolResults = Array.isArray(event.toolResults) ? event.toolResults : []

  return rawToolResults
    .map((toolResult) => {
      if (!isRecord(toolResult)) {
        return null
      }
      const name =
        (typeof toolResult.toolName === "string" && toolResult.toolName) ||
        (typeof toolResult.name === "string" && toolResult.name) ||
        ""
      const content = Array.isArray(toolResult.content)
        ? toolResult.content
            .map((item) =>
              isRecord(item) && item.type === "text" && typeof item.text === "string" ? item.text : "",
            )
            .filter((item) => item.length > 0)
            .join("\n")
        : ""
      return name ? { name, isError: toolResult.isError === true, contentText: content } : null
    })
    .filter(
      (
        toolResult,
      ): toolResult is { name: string; isError: boolean; contentText: string } => Boolean(toolResult),
    )
}

function normalizeActivityStatus(status: AgentInfo["status"]): "completed" | "failed" | "aborted" {
  if (status === "completed" || status === "failed" || status === "aborted") {
    return status
  }
  return "aborted"
}

export function truncate(value: string | undefined, maxLength: number): string {
  if (!value) {
    return ""
  }

  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxLength) {
    return normalized
  }

  if (maxLength <= 1) {
    return normalized.slice(0, maxLength)
  }

  return `${normalized.slice(0, maxLength - 1)}…`
}

export function truncateArgs(value: unknown, maxLength: number): string {
  return truncate(stringifyForActivity(value), maxLength)
}

export function truncateResult(value: unknown, maxLength: number): string {
  return truncate(stringifyForActivity(value), maxLength)
}

function stringifyForActivity(value: unknown): string {
  if (typeof value === "string") {
    return value
  }

  const sanitized = sanitizeForActivity(value)
  if (typeof sanitized === "string") {
    return sanitized
  }

  try {
    return JSON.stringify(sanitized)
  } catch {
    return String(sanitized)
  }
}

function sanitizeForActivity(value: unknown): unknown {
  if (value == null) {
    return value
  }

  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }

  if (typeof value === "bigint") {
    return value.toString()
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForActivity(item))
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [key, sanitizeForActivity(entryValue)]),
    )
  }

  if (typeof value === "object") {
    return String(value)
  }

  return value
}

function isWriteTool(toolName: string): boolean {
  return toolName === "write" || toolName === "edit"
}

function toolResultTargetsFile(contentText: string, fileName: string): boolean {
  return contentText.includes(fileName)
}

function countNewlines(value: string): number {
  return value.match(/\n/g)?.length ?? 0
}

function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const available = signals.filter((signal): signal is AbortSignal => Boolean(signal))
  if (available.length === 0) {
    return undefined
  }
  if (available.length === 1) {
    return available[0]
  }
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(available)
  }

  const controller = new AbortController()
  for (const signal of available) {
    forwardAbort(signal, controller)
  }
  return controller.signal
}

function forwardAbort(source: AbortSignal, target: AbortController): void {
  if (source.aborted) {
    target.abort(source.reason)
    return
  }

  source.addEventListener(
    "abort",
    () => {
      if (!target.signal.aborted) {
        target.abort(source.reason)
      }
    },
    { once: true },
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function rejectAfterMs<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  abortSignal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error(message))
      }
    }, ms)

    const onAbort = () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`${message}: 被中断`))
      }
    }
    abortSignal?.addEventListener("abort", onAbort, { once: true })

    promise.then(
      (value) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          abortSignal?.removeEventListener("abort", onAbort)
          resolve(value)
        }
      },
      (error) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          abortSignal?.removeEventListener("abort", onAbort)
          reject(error)
        }
      },
    )
  })
}

function isToolDefinition(value: unknown): value is ToolDefinition {
  return isRecord(value) && typeof value.name === "string" && typeof value.execute === "function"
}
