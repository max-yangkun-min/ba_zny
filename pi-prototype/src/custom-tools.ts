import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { Type, type TSchema } from "@sinclair/typebox"

import type {
  AgentToolResult,
  ExtensionContext,
  ToolDefinition,
} from "./pi-shim.js"
import { buildSkillTree } from "./skill-tree.js"
import type { SkillClient } from "./skill-client.js"
import type { CustomToolDeps, JsonObject, JsonValue, McpToolInfo } from "./types.js"
import { compactRecord, isRecord, isString, readBoolean, readNumber, readString } from "./utils.js"

const spawnAgentParameters = Type.Object({
  skill_id: Type.String({ description: "技能 ID，用于为子智能体提供上下文" }),
  task: Type.String({ description: "分配给子智能体的具体任务描述" }),
  output_dir: Type.Optional(Type.String({ description: "子智能体工作目录名，默认由系统生成" })),
  blocking: Type.Boolean({
    description: "true 表示等待子智能体执行完成，false 表示后台执行",
    default: true,
  }),
  timeout_minutes: Type.Optional(
    Type.Number({
      description: "blocking 模式超时时间，单位分钟，默认 30",
      minimum: 1,
      default: 30,
    }),
  ),
})

const searchSkillsParameters = Type.Object({
  query: Type.String({ description: "搜索技能的关键词" }),
  limit: Type.Optional(
    Type.Integer({
      description: "返回条目上限，默认 10",
      minimum: 1,
      maximum: 50,
      default: 10,
    }),
  ),
})

const skillIdParameters = Type.Object({
  skill_id: Type.String({ description: "技能 ID" }),
})

const startBackgroundParameters = Type.Object({
  command: Type.String({ description: "要执行的命令" }),
  args: Type.Optional(Type.Array(Type.String({ description: "命令参数" }))),
  cwd: Type.Optional(Type.String({ description: "工作目录，默认当前 workspace" })),
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
})

const checkBackgroundParameters = Type.Object({
  background_id: Type.String({ description: "后台任务 ID" }),
  tail_lines: Type.Optional(
    Type.Integer({
      description: "读取日志尾部的行数，默认 100",
      minimum: 1,
      maximum: 500,
      default: 100,
    }),
  ),
})

const SKILL_TREE_NOTE =
  "注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，" +
  "层级关系和排列顺序可能与技能设计者的原意不完全一致。" +
  "请结合技能正文内容认真理解每个子技能的实际作用和执行逻辑，" +
  "不要仅凭树状结构推断执行顺序或优先级。" +
  "标记为「已展开」的节点表示该技能已在树的其他位置完整展示过，不再重复展开。"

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
      description: "在 Skill Registry 中搜索技能，返回匹配技能及其 MCP 能力。",
      parameters: searchSkillsParameters,
      async execute(_toolCallId, rawParams) {
        const params = rawParams as Record<string, unknown>
        const results = await deps.skillClient.search(
          readRequiredString(params, "query"),
          readNumber(params, "limit") ?? 10,
        )

        return jsonResult({
          results: results.map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            dir_name: skill.dirName,
            has_mcp_tools: skill.hasMcpTools,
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
        const [content, tree] = await Promise.all([
          deps.skillClient.getContent(skillId),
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
          has_mcp_tools: content.hasMcpTools,
          content: content.content,
          skill_tree: formatSkillTree(tree),
        })
      },
    },
    {
      name: "load_skill",
      label: "加载技能",
      description: "加载技能的 MCP 工具，并注册到当前智能体可用工具集中。",
      parameters: skillIdParameters,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        const params = rawParams as Record<string, unknown>
        const skillId = readRequiredString(params, "skill_id")
        const skill = await deps.skillClient.getContent(skillId)
        const agentId = resolveCurrentAgentId(ctx, deps)

        if (!agentId) {
          throw new Error("无法确定当前智能体 ID，无法注册已加载的技能工具")
        }

        let tools: McpToolInfo[] = []
        if (skill.hasMcpTools) {
          tools = await deps.mcpClientPool.listTools(skill.dirName)
        } else {
          try {
            tools = await deps.mcpClientPool.listTools(skill.dirName)
          } catch {
            // hasMcpTools 标记为 false 且 MCP 端点不可用，跳过
          }
        }
        const wrappedTools = tools.map((tool) => mcpToolToDefinition(skill.dirName, tool, deps.mcpClientPool))

        const activeToolNames = await deps.agentManager.registerLoadedSkillTools(
          agentId,
          skill.id,
          wrappedTools,
        )

        signal?.throwIfAborted()

        return jsonResult({
          skill_id: skill.id,
          dir_name: skill.dirName,
          loaded_tools: tools.map((tool) => ({
            name: namespaceToolName(skill.dirName, tool.name),
            description: tool.description,
            input_schema: tool.inputSchema,
          })),
          active_tools: activeToolNames,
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

export interface McpCallable {
  callTool(
    skillDirName: string,
    toolName: string,
    args?: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>
}

export function mcpToolToDefinition(
  skillDirName: string,
  tool: McpToolInfo,
  mcpPool: McpCallable,
): ToolDefinition {
  return {
    name: namespaceToolName(skillDirName, tool.name),
    label: tool.name,
    description: tool.description,
    parameters: jsonSchemaToTypeBox(tool.inputSchema),
    async execute(_toolCallId, rawParams) {
      const result = await mcpPool.callTool(
        skillDirName,
        tool.name,
        isRecord(rawParams) ? rawParams : {},
      )
      if (result.isError) {
        throw new Error(result.text)
      }
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: {},
      }
    },
  }
}

export function namespaceToolName(skillDirName: string, toolName: string): string {
  return `${sanitizeSegment(skillDirName)}____${sanitizeSegment(toolName)}`
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
}

function jsonSchemaToTypeBox(schema: JsonValue): TSchema {
  if (!isRecord(schema)) {
    return Type.Any()
  }

  const oneOf = readSchemaArray(schema, "oneOf") ?? readSchemaArray(schema, "anyOf")
  if (oneOf && oneOf.length > 0) {
    const variants = oneOf.map((item) => jsonSchemaToTypeBox(item))
    return variants.length === 1 ? variants[0] : Type.Union(variants)
  }

  const enumValues = Array.isArray(schema.enum) ? schema.enum : undefined
  if (enumValues && enumValues.length > 0) {
    const literals = enumValues
      .filter((value): value is string | number | boolean => {
        return ["string", "number", "boolean"].includes(typeof value)
      })
      .map((value) => Type.Literal(value))
    if (literals.length === 1) {
      return literals[0]
    }
    if (literals.length > 1) {
      return Type.Union(literals)
    }
  }

  const types = normalizeTypes(schema.type)
  if (types.length > 1) {
    return Type.Union(types.map((typeName) => jsonSchemaToTypeBox({ ...schema, type: typeName })))
  }

  const description = typeof schema.description === "string" ? schema.description : undefined
  const primaryType = types[0]

  switch (primaryType) {
    case "string":
      return Type.String({ description })
    case "integer":
      return Type.Integer({ description })
    case "number":
      return Type.Number({ description })
    case "boolean":
      return Type.Boolean({ description })
    case "array":
      return Type.Array(jsonSchemaToTypeBox((schema.items as JsonValue) ?? {}), { description })
    case "object":
      return objectSchemaToTypeBox(schema, description)
    default:
      return Type.Unsafe(schema as Record<string, unknown>)
  }
}

function objectSchemaToTypeBox(schema: JsonObject, description?: string): TSchema {
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter(isString) : [])
  const mapped = Object.fromEntries(
    Object.entries(properties).map(([key, value]) => {
      const propertySchema = jsonSchemaToTypeBox(value as JsonValue)
      return [key, required.has(key) ? propertySchema : Type.Optional(propertySchema)]
    }),
  )

  return Type.Object(mapped, {
    description,
    additionalProperties: schema.additionalProperties !== false,
  })
}

function normalizeTypes(type: unknown): string[] {
  if (typeof type === "string") {
    return [type]
  }
  if (Array.isArray(type)) {
    return type.filter(isString)
  }
  return []
}

function readSchemaArray(record: JsonObject, key: string): JsonValue[] | undefined {
  const value = record[key]
  return Array.isArray(value) ? value : undefined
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
  return Array.isArray(value) ? value.filter(isString) : []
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
