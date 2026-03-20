import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type {
  AgentToolResult,
  ExtensionContext,
  ToolDefinition,
} from "./pi-shim.js"
import { buildSkillTree } from "./skill-tree.js"
import type { SkillClient } from "./skill-client.js"
import { sanitizeSkillId, skillsDir, unsanitizeSkillId } from "./skill-downloader.js"
import type { CustomToolDeps, JsonObject, SkillContent } from "./types.js"
import { compactRecord, isRecord, readBoolean, readNumber, readString } from "./utils.js"

const execFileAsync = promisify(execFile)
const PYTHON_EXECUTABLE = process.env.PYTHON ?? process.env.PYTHON3 ?? "python3"
const SKILL_RUNNER_TIMEOUT_MS = 5 * 60_000
const SKILL_RUNNER_MAX_BUFFER = 20 * 1024 * 1024

const spawnAgentParameters = {
  type: "object",
  properties: {
    skill_id: {
      type: "string",
      description: "技能 ID，用于为子智能体提供上下文",
    },
    task: {
      type: "string",
      description: "分配给子智能体的具体任务描述",
    },
    output_dir: {
      type: "string",
      description: "子智能体工作目录名，默认由系统生成",
    },
    blocking: {
      type: "boolean",
      description: "true 表示等待子智能体执行完成，false 表示后台执行",
      default: true,
    },
    timeout_minutes: {
      type: "number",
      description: "blocking 模式超时时间，单位分钟，默认 30",
      minimum: 1,
      default: 30,
    },
  },
  required: ["skill_id", "task"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const searchSkillsParameters = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "搜索技能的关键词",
    },
    limit: {
      type: "integer",
      description: "返回条目上限，默认 10",
      minimum: 1,
      maximum: 50,
      default: 10,
    },
  },
  required: ["query"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const skillIdParameters = {
  type: "object",
  properties: {
    skill_id: {
      type: "string",
      description: "技能 ID",
    },
  },
  required: ["skill_id"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const skillToolDetailParameters = {
  type: "object",
  properties: {
    skill_id: {
      type: "string",
      description: "技能 ID",
    },
    tool_name: {
      type: "string",
      description: "技能工具名称",
    },
  },
  required: ["skill_id", "tool_name"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const runSkillToolParameters = {
  type: "object",
  properties: {
    skill_id: {
      type: "string",
      description: "技能 ID",
    },
    tool_name: {
      type: "string",
      description: "技能工具名称",
    },
    args: {
      type: "object",
      description: "传给技能工具的参数对象",
      additionalProperties: true,
    },
  },
  required: ["skill_id", "tool_name"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const startBackgroundParameters = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "要执行的命令",
    },
    args: {
      type: "array",
      items: { type: "string", description: "命令参数" },
    },
    cwd: {
      type: "string",
      description: "工作目录，默认当前 workspace",
    },
    env: {
      type: "object",
      additionalProperties: { type: "string" },
    },
  },
  required: ["command"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const checkBackgroundParameters = {
  type: "object",
  properties: {
    background_id: {
      type: "string",
      description: "后台任务 ID",
    },
    tail_lines: {
      type: "integer",
      description: "读取日志尾部的行数，默认 100",
      minimum: 1,
      maximum: 500,
      default: 100,
    },
  },
  required: ["background_id"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

const SKILL_TREE_NOTE =
  "注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，" +
  "层级关系和排列顺序可能与技能设计者的原意不完全一致。" +
  "请结合技能正文内容认真理解每个子技能的实际作用和执行逻辑，" +
  "不要仅凭树状结构推断执行顺序或优先级。" +
  "标记为「已展开」的节点表示该技能已在树的其他位置完整展示过，不再重复展开。"

let skillRunnerPathCache: string | undefined

export interface SkillToolSummary {
  name: string
  description: string
}

export interface SkillToolDetail {
  name: string
  description: string
  args_schema: JsonObject
}

interface SkillRunnerFailure {
  success: false
  error: string
  traceback?: string
}

interface SkillRunnerSuccess {
  success: true
  result: unknown
}

export function createCustomTools(deps: CustomToolDeps): ToolDefinition[] {
  return [
    {
      name: "spawn_agent",
      label: "派发子智能体",
      description:
        "创建并启动一个子智能体。blocking=true 时等待 result.md，blocking=false 时立即返回 agent_id 和工作目录。",
      parameters: spawnAgentParameters,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        const params = rawParams as Record<string, unknown>
        const blocking = readBoolean(params, "blocking") ?? true
        const timeoutMinutes = readNumber(params, "timeout_minutes") ?? 30

        const agent = await deps.agentManager.createChildAgent({
          parentId: resolveParentAgentId(ctx, deps),
          skillId: readRequiredString(params, "skill_id", signal),
          task: readRequiredString(params, "task", signal),
          outputDir: readString(params, "output_dir"),
          blocking,
          timeoutMinutes,
          abortSignal: blocking ? combineAbortSignals(signal, createTimeoutSignal(timeoutMinutes)) : signal,
        })

        if (!blocking) {
          return jsonResult({
            agent_id: agent.id,
            work_dir: agent.workDir,
            status: agent.status,
          })
        }

        const artifacts = await readAgentArtifacts(agent.workDir)
        return jsonResult({
          agent_id: agent.id,
          work_dir: agent.workDir,
          status: agent.status,
          result: artifacts.result,
          error: artifacts.error,
        })
      },
    },
    {
      name: "search_skills",
      label: "搜索技能",
      description: "在 Skill Registry 中搜索技能，返回匹配技能及其元数据。",
      parameters: searchSkillsParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const query = readRequiredString(params, "query")
        const limit = readNumber(params, "limit") ?? 10

        const [remoteResults, localResults] = await Promise.all([
          deps.skillClient.search(query, limit).catch(() => []),
          scanLocalSkills(deps.sessionDir, query),
        ])

        const remoteIds = new Set(remoteResults.map((s) => s.id))
        const merged = [
          ...localResults.filter((s) => !remoteIds.has(s.id)),
          ...remoteResults,
        ].slice(0, limit)

        return jsonResult({
          results: merged.map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            dir_name: skill.dirName,
          })),
        })
      },
    },
    {
      name: "get_skill_content",
      label: "获取技能内容",
      description: "获取 SKILL.md 正文，并附带技能树索引信息。",
      parameters: skillIdParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")

        const getContent = async (): Promise<SkillContent> => {
          try {
            return await deps.skillClient.getContent(skillId)
          } catch (error) {
            const canFallback =
              (isRecord(error) && error.status === 404) ||
              error instanceof TypeError ||
              (isRecord(error) && error.code === "ECONNREFUSED")
            if (!canFallback) throw error
            // 仅当本地确实有该 skill 时才 fallback，否则抛出原始错误
            const localPath = join(skillsDir(deps.sessionDir), sanitizeSkillId(skillId), "SKILL.md")
            if (!existsSync(localPath)) throw error
            return await readLocalSkillContent(deps.sessionDir, skillId)
          }
        }

        const [content, tree] = await Promise.all([
          getContent(),
          (async () => {
            try {
              return await buildSkillTree(deps.skillClient as unknown as SkillClient, skillId)
            } catch {
              return ""
            }
          })(),
        ])

        return jsonResult({
          skill_id: content.id,
          name: content.name,
          description: content.description,
          dir_name: content.dirName,
          content: content.content,
          skill_tree: formatSkillTree(tree),
        })
      },
    },
    {
      name: "list_skill_tools",
      label: "列出技能工具",
      description: "列出已下载技能的所有可用工具。",
      parameters: skillIdParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")
        const tools = await listSkillTools(deps.sessionDir, skillId)

        return jsonResult({
          skill_id: skillId,
          tools,
        })
      },
    },
    {
      name: "get_skill_tool_detail",
      label: "获取技能工具详情",
      description: "获取技能中某个工具的详细信息，包括功能描述和参数 Schema。",
      parameters: skillToolDetailParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")
        const toolName = readRequiredString(params, "tool_name")
        const detail = await getSkillToolDetail(deps.sessionDir, skillId, toolName)

        return jsonResult({
          skill_id: skillId,
          ...detail,
        })
      },
    },
    {
      name: "run_skill_tool",
      label: "执行技能工具",
      description: "执行技能中的某个工具，并自动注入 session_dir。",
      parameters: runSkillToolParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")
        const toolName = readRequiredString(params, "tool_name")
        const toolArgs = readJsonObject(params, "args")
        const result = await runSkillTool(deps.sessionDir, skillId, toolName, toolArgs)

        return jsonResult({
          skill_id: skillId,
          tool_name: toolName,
          result,
        })
      },
    },
    {
      name: "download_skill",
      label: "下载技能",
      description: "将技能下载到当前 session 的本地技能目录，并递归下载其引用的子技能。",
      parameters: skillIdParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")
        const result = await deps.downloadSkill(skillId)

        return jsonResult({
          skill_id: skillId,
          downloaded: result.downloaded,
          skipped: result.skipped,
          failed: result.failed,
        })
      },
    },
    {
      name: "start_background",
      label: "启动后台任务",
      description: "启动一个后台进程，并把 stdout/stderr 写入日志文件。",
      parameters: startBackgroundParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const task = await deps.agentManager.startBackground({
          command: readRequiredString(params, "command"),
          args: readStringArray(params, "args"),
          cwd: readString(params, "cwd"),
          env: readStringRecord(params, "env"),
        })

        return jsonResult({
          background_id: task.id,
          status: task.status,
          pid: task.pid,
          stdout_path: task.stdoutPath,
          stderr_path: task.stderrPath,
        })
      },
    },
    {
      name: "check_background",
      label: "检查后台任务",
      description: "读取后台任务状态与日志尾部内容。",
      parameters: checkBackgroundParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const result = await deps.agentManager.checkBackground({
          id: readRequiredString(params, "background_id"),
          tailLines: readNumber(params, "tail_lines") ?? 100,
        })

        return jsonResult({
          task: result.task,
          stdout_tail: result.stdoutTail,
          stderr_tail: result.stderrTail,
        })
      },
    },
  ]
}

export function resolveSkillPath(sessionDir: string, skillId: string): string {
  return join(skillsDir(sessionDir), sanitizeSkillId(skillId))
}

export async function listSkillTools(
  sessionDir: string,
  skillId: string,
): Promise<SkillToolSummary[]> {
  const skillPath = resolveSkillPath(sessionDir, skillId)
  const { existsSync } = await import("node:fs")
  if (!existsSync(skillPath)) {
    throw new Error(`技能尚未下载到本地: ${skillId}，请先使用 download_skill 下载`)
  }

  const payload = await runSkillRunner(depsForRunner(sessionDir, skillId), ["--list"])
  if (!Array.isArray(payload)) {
    throw new Error("skill-runner --list 返回格式错误")
  }

  return payload
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item) => ({
      name: readRequiredString(item, "name"),
      description: readString(item, "description") ?? "",
    }))
}

export async function getSkillToolDetail(
  sessionDir: string,
  skillId: string,
  toolName: string,
): Promise<SkillToolDetail> {
  const payload = await runSkillRunner(depsForRunner(sessionDir, skillId), ["--detail", toolName])
  if (!isRecord(payload)) {
    throw new Error("skill-runner --detail 返回格式错误")
  }
  if (typeof payload.error === "string") {
    throw new Error(payload.error)
  }

  const argsSchema = isRecord(payload.args_schema) ? (payload.args_schema as JsonObject) : {}
  return {
    name: readRequiredString(payload, "name"),
    description: readString(payload, "description") ?? "",
    args_schema: argsSchema,
  }
}

export async function runSkillTool(
  sessionDir: string,
  skillId: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const payload = await runSkillRunner<SkillRunnerFailure | SkillRunnerSuccess>(
    depsForRunner(sessionDir, skillId),
    [
      "--run",
      toolName,
      "--session-dir",
      sessionDir,
      "--args",
      JSON.stringify(args),
    ],
  )

  if (!isRecord(payload) || payload.success !== true) {
    const errorMessage =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : "skill-runner --run 返回格式错误"
    throw new Error(errorMessage)
  }

  return payload.result
}

function depsForRunner(sessionDir: string, skillId: string): {
  sessionDir: string
  skillId: string
} {
  return { sessionDir, skillId }
}

async function runSkillRunner<T = unknown>(
  input: { sessionDir: string; skillId: string },
  args: string[],
): Promise<T> {
  const skillPath = resolveSkillPath(input.sessionDir, input.skillId)
  const runnerPath = resolveSkillRunnerPath()

  try {
    const { stdout } = await execFileAsync(
      PYTHON_EXECUTABLE,
      [runnerPath, skillPath, ...args],
      {
        timeout: SKILL_RUNNER_TIMEOUT_MS,
        maxBuffer: SKILL_RUNNER_MAX_BUFFER,
      },
    )
    return parseSkillRunnerOutput<T>(stdout)
  } catch (error) {
    const stdout = isRecord(error) && typeof error.stdout === "string" ? error.stdout : ""
    const stderr = isRecord(error) && typeof error.stderr === "string" ? error.stderr.trim() : ""
    const parsed = stdout ? tryParseJson(stdout) : undefined
    if (isRecord(parsed) && typeof parsed.error === "string") {
      throw new Error(parsed.error)
    }

    const fallbackMessage =
      stderr ||
      (error instanceof Error ? error.message : String(error)) ||
      "skill-runner 执行失败"
    throw new Error(fallbackMessage)
  }
}

function resolveSkillRunnerPath(): string {
  if (skillRunnerPathCache) {
    return skillRunnerPathCache
  }

  const currentDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(currentDir, "skill-runner.py"),
    join(currentDir, "../src/skill-runner.py"),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      skillRunnerPathCache = candidate
      return candidate
    }
  }

  throw new Error("未找到 skill-runner.py")
}

function parseSkillRunnerOutput<T>(stdout: string): T {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error("skill-runner 未返回 JSON")
  }

  const parsed = tryParseJson(trimmed)
  if (parsed === undefined) {
    throw new Error(`skill-runner 返回了无法解析的输出: ${trimmed}`)
  }

  return parsed as T
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function resolveCurrentAgentId(
  ctx: ExtensionContext | undefined,
  deps: Pick<CustomToolDeps, "agentManager">,
): string | undefined {
  if (!ctx) {
    return undefined
  }

  const ctxRecord = ctx as unknown as Record<string, unknown>
  const metadata = isRecord(ctxRecord.metadata)
    ? (ctxRecord.metadata as Record<string, unknown>)
    : undefined
  return (
    readString(ctx, "agentId") ??
    readString(ctx, "agent_id") ??
    readString(metadata, "agentId") ??
    readString(metadata, "agent_id") ??
    deps.agentManager.resolveAgentIdByWorkDir(ctx.cwd)
  )
}

function resolveParentAgentId(
  ctx: ExtensionContext | undefined,
  deps: Pick<CustomToolDeps, "agentManager">,
): string {
  const parentId = resolveCurrentAgentId(ctx, deps)
  if (!parentId) {
    throw new Error("spawn_agent 缺少 parentId，且当前上下文未提供 agentId")
  }
  return parentId
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  signal?: AbortSignal,
  required = true,
): string {
  const value = readString(record, key)
  if (value) {
    return value
  }
  if (required) {
    signal?.throwIfAborted?.()
    throw new Error(`缺少必填参数: ${key}`)
  }
  return ""
}

function readJsonObject(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key]
  if (value == null) {
    return {}
  }
  if (!isRecord(value)) {
    throw new Error(`${key} 必须是对象`)
  }
  return value
}

function formatSkillTree(tree: string): string {
  if (!tree) {
    return ""
  }

  return `<system-reminder>\n${SKILL_TREE_NOTE}\n</system-reminder>\n\n${tree}`
}

function readStringArray(record: unknown, key: string): string[] {
  if (!isRecord(record)) {
    return []
  }
  const value = record[key]
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function readStringRecord(record: unknown, key: string): Record<string, string> | undefined {
  if (!isRecord(record)) {
    return undefined
  }
  const value = record[key]
  if (!isRecord(value)) {
    return undefined
  }

  const entries = Object.entries(value).filter((entry): entry is [string, string] => {
    return typeof entry[1] === "string"
  })
  return Object.fromEntries(entries)
}

async function readAgentArtifacts(workDir: string): Promise<{
  result?: string
  error?: string
}> {
  const [result, error] = await Promise.all([
    readOptionalFile(join(workDir, "result.md")),
    readOptionalFile(join(workDir, "error.json")),
  ])

  return compactRecord({ result, error })
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined
    }
    throw error
  }
}

function textResult(text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details: {},
  }
}

function jsonResult(payload: unknown): AgentToolResult<unknown> {
  return textResult(JSON.stringify(payload, null, 2))
}

function createTimeoutSignal(timeoutMinutes: number): AbortSignal | undefined {
  if (timeoutMinutes <= 0 || typeof AbortSignal.timeout !== "function") {
    return undefined
  }

  return AbortSignal.timeout(timeoutMinutes * 60_000)
}

async function scanLocalSkills(sessionDir: string, query: string): Promise<SkillContent[]> {
  try {
    const dir = skillsDir(sessionDir)
    const entries = await readdir(dir, { withFileTypes: true })
    const skills: SkillContent[] = []
    const lowerQuery = query.toLowerCase()

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      try {
        const skillId = unsanitizeSkillId(entry.name)
        const skill = await readLocalSkillContent(sessionDir, skillId)
        if (
          !query ||
          skill.name.toLowerCase().includes(lowerQuery) ||
          skill.description.toLowerCase().includes(lowerQuery) ||
          skillId.toLowerCase().includes(lowerQuery)
        ) {
          skills.push(skill)
        }
      } catch {
        continue
      }
    }

    return skills
  } catch {
    return []
  }
}

async function readLocalSkillContent(sessionDir: string, skillId: string): Promise<SkillContent> {
  const skillPath = join(skillsDir(sessionDir), sanitizeSkillId(skillId), "SKILL.md")
  const raw = await readFile(skillPath, "utf8")
  const { frontmatter } = parseFrontmatter(raw)

  return {
    id: skillId,
    name: readString(frontmatter, "name") ?? skillId,
    description: readString(frontmatter, "description") ?? "",
    dirName: sanitizeSkillId(skillId),
    content: raw,
    local: true,
  }
}

function parseFrontmatter(content: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  const match = content.match(/^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/)
  if (!match) {
    return { frontmatter: {}, body: content.trim() }
  }

  const frontmatter: Record<string, unknown> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const colonIdx = line.indexOf(":")
    if (colonIdx === -1) continue
    const key = line.slice(0, colonIdx).trim()
    const value = line.slice(colonIdx + 1).trim()
    if (key) frontmatter[key] = value
  }

  return { frontmatter, body: match[2].trim() }
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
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
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener(
      "abort",
      () => {
        if (!controller.signal.aborted) {
          controller.abort(signal.reason)
        }
      },
      { once: true },
    )
  }
  return controller.signal
}
