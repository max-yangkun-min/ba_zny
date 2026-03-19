#!/usr/bin/env node

import { constants as fsConstants } from "node:fs"
import { access, readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { config as loadEnv } from "dotenv"

import { AgentManager } from "./agent-manager.js"
import { createActivityFeedExtension } from "./activity-feed.js"
import { createAskUserQuestionExtension } from "./ask-user-question.js"
import { createPlanModeExtension } from "./plan-mode.js"
import {
  InteractiveMode,
  getModel,
  initTheme,
  runPrintMode,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type Model,
} from "./pi-shim.js"
import type { AgentInfo, AggregatedStats, BackgroundTaskInfo } from "./types.js"

interface CliOptions {
  workspace: string
  prompt?: string
  print: boolean
}

async function main(): Promise<void> {
  loadEnv()

  const options = await parseCliArgs(process.argv.slice(2))
  const workspace = resolve(options.workspace)
  const model = loadModel()
  const manager = new AgentManager({ workspace, model })
  const session = await manager.createRootSession({
    task: options.prompt,
    extensions: [
      createPlanModeExtension({
        workspace: manager.sessionDir,
        skillClient: manager.skillClient,
        sessionDir: manager.sessionDir,
      }),
      createAskUserQuestionExtension(),
      createRuntimeCommandsExtension(manager),
      createInteractPrefixExtension(manager),
      createActivityFeedExtension(manager),
    ],
  })

  const interactive = !options.print && !options.prompt && process.stdin.isTTY === true
  initTheme(session.settingsManager.getTheme(), interactive)

  try {
    if (interactive) {
      // Compaction 后自动继续执行：threshold compaction 完成后 pi-mono 不会自动恢复，
      // 通过 followUp 注入 continuation 消息触发 agent.continue()
      // 仅在交互模式下启用，避免 --prompt/--print 模式退出时的竞态
      session.subscribe((event) => {
        if (
          event.type === "auto_compaction_end" &&
          !event.willRetry &&
          !event.aborted &&
          event.result
        ) {
          void session.followUp("继续执行未完成的任务")
        }
      })
      const mode = new InteractiveMode(session)
      await mode.run()
      return
    }

    await runPrintMode(session, {
      mode: "text",
      initialMessage: options.prompt ?? "",
    })
  } finally {
    await manager.dispose().catch(() => undefined)
  }
}

/**
 * In interactive mode, InteractiveMode calls session.prompt() directly,
 * bypassing AgentManager. This extension listens for agent_start (fires once
 * per prompt() call) and extracts the latest user message to update the
 * Helicone interact prefix so each REPL turn gets a distinct path.
 */
function createInteractPrefixExtension(manager: AgentManager): ExtensionFactory {
  return (pi) => {
    pi.on("agent_start", (_event: unknown, ctx: ExtensionContext) => {
      const lastUserMessage = extractLastUserMessage(ctx)
      if (lastUserMessage) {
        manager.updateInteractPrefix(lastUserMessage)
      }
    })
  }
}

function extractLastUserMessage(ctx: ExtensionContext): string | undefined {
  const entries = ctx.sessionManager.getEntries()
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.type !== "message") continue
    if (entry.message.role !== "user") continue
    const content = entry.message.content
    if (typeof content === "string") return content
    if (Array.isArray(content)) {
      const text = content
        .filter((b): b is { type: "text"; text: string } =>
          b.type === "text" && typeof b.text === "string",
        )
        .map((b) => b.text)
        .join(" ")
      if (text.length > 0) return text
    }
  }
  return undefined
}

function createRuntimeCommandsExtension(manager: AgentManager): ExtensionFactory {
  return (pi) => {
    pi.registerCommand("agents", {
      description: "列出全部智能体及状态",
      handler: async (_args) => {
        emitMarkdown(pi, "agents-list", renderAgents(manager.listAgents()))
      },
    })

    pi.registerCommand("agent", {
      description: "查看指定智能体的输出",
      handler: async (args) => {
        const agentId = args.trim() || "root"
        const agent = manager.listAgents().find((item) => item.id === agentId)
        if (!agent) {
          emitMarkdown(pi, "agent-detail", `# Agent\n\n未找到智能体: ${agentId}`)
          return
        }

        emitMarkdown(pi, "agent-detail", await renderAgentDetail(agent))
      },
    })

    pi.registerCommand("abort", {
      description: "终止指定智能体",
      handler: async (args) => {
        const agentId = args.trim()
        if (!agentId) {
          emitMarkdown(pi, "agent-abort", "# Abort\n\n用法: /abort <id>")
          return
        }

        await manager.abortAgent(agentId)
        emitMarkdown(pi, "agent-abort", `# Abort\n\n已终止智能体: ${agentId}`)
      },
    })

    pi.registerCommand("bg", {
      description: "查看后台任务或日志",
      handler: async (args) => {
        const backgroundId = args.trim()
        if (!backgroundId) {
          emitMarkdown(pi, "bg-list", renderBackgroundList(manager.listBackgroundTasks()))
          return
        }

        const result = await manager.checkBackground({ id: backgroundId, tailLines: 120 })
        emitMarkdown(
          pi,
          "bg-detail",
          [
            "# Background Task",
            "",
            `- id: ${result.task.id}`,
            `- status: ${result.task.status}`,
            `- cwd: ${result.task.cwd}`,
            "",
            "## stdout",
            "```text",
            result.stdoutTail || "(empty)",
            "```",
            "",
            "## stderr",
            "```text",
            result.stderrTail || "(empty)",
            "```",
          ].join("\n"),
        )
      },
    })

    pi.registerCommand("cost", {
      description: "查看全部智能体的费用汇总",
      handler: async () => {
        emitMarkdown(pi, "cost-summary", renderCostSummary(manager.getAggregatedStats()))
      },
    })

    pi.registerCommand("memory", {
      description: "查看当前用户长期记忆",
      handler: async () => {
        emitMarkdown(pi, "memory-view", await renderMemory(manager))
      },
    })
  }
}

function emitMarkdown(
  pi: ExtensionAPI,
  customType: string,
  content: string,
): void {
  pi.sendMessage(
    {
      customType,
      content,
      display: true,
    },
    { triggerTurn: false },
  )
}

async function parseCliArgs(argv: string[]): Promise<CliOptions> {
  let workspace = join(process.cwd(), "workspace")
  let print = false
  const promptParts: string[] = []

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]

    if (arg === "--workspace") {
      const value = argv[index + 1]
      if (!value) {
        throw new Error("--workspace 缺少路径参数")
      }
      workspace = value
      index += 1
      continue
    }

    if (arg === "--print" || arg === "-p") {
      print = true
      continue
    }

    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    }

    promptParts.push(arg)
  }

  const pipedInput = await readPipedStdin()
  const prompt = [pipedInput, promptParts.join(" ").trim()].filter(Boolean).join("\n\n")

  return {
    workspace,
    print,
    prompt: prompt.length > 0 ? prompt : undefined,
  }
}

async function readPipedStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) {
    return undefined
  }

  return new Promise((resolve) => {
    let data = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      data += chunk
    })
    process.stdin.on("end", () => {
      const trimmed = data.trim()
      resolve(trimmed.length > 0 ? trimmed : undefined)
    })
    process.stdin.resume()
  })
}

function loadModel(): Model<any> | undefined {
  const provider = process.env.LLM_PROVIDER
  const modelId = process.env.LLM_MODEL
  if (!provider || !modelId) {
    return undefined
  }
  try {
    const model = (getModel as (provider: string, modelId: string) => Model<any>)(provider, modelId)
    if (model) {
      console.log(`LLM: ${modelId} via ${provider}`)
    }
    return model
  } catch {
    console.warn(`无法加载模型 ${provider}/${modelId}，将使用默认模型`)
    return undefined
  }
}

function printHelp(): void {
  console.log(
    [
      "Usage: pi-prototype [--workspace <dir>] [--print] [prompt]",
      "",
      "Options:",
      "  --workspace <dir>   指定工作目录",
      "  --print, -p         使用 print mode 单次执行",
    ].join("\n"),
  )
}

function renderAgents(agents: AgentInfo[]): string {
  if (agents.length === 0) {
    return "# Agents\n\n暂无智能体。"
  }

  const lines = agents.map((agent) => {
    const parent = agent.parentId ?? "root"
    const skill = agent.skillId ?? "-"
    return `- ${agent.id} [${agent.status}] parent=${parent} skill=${skill} task=${agent.task || "-"}`
  })

  return ["# Agents", "", ...lines].join("\n")
}

async function renderAgentDetail(agent: AgentInfo): Promise<string> {
  const files = await Promise.all([
    readOptionalFile(join(agent.workDir, "progress.md")),
    readOptionalFile(join(agent.workDir, "findings.md")),
    readOptionalFile(join(agent.workDir, "result.md")),
    readOptionalFile(join(agent.workDir, "error.json")),
  ])

  const sections: string[] = [
    "# Agent",
    "",
    `- id: ${agent.id}`,
    `- status: ${agent.status}`,
    `- work_dir: ${agent.workDir}`,
    `- skill_id: ${agent.skillId ?? "-"}`,
    `- task: ${agent.task || "-"}`,
  ]

  const labels = ["progress.md", "findings.md", "result.md", "error.json"]
  for (let index = 0; index < files.length; index += 1) {
    if (!files[index]) {
      continue
    }
    sections.push("", `## ${labels[index]}`, "```text", files[index] as string, "```")
  }

  return sections.join("\n")
}

function renderBackgroundList(tasks: BackgroundTaskInfo[]): string {
  if (tasks.length === 0) {
    return "# Background Tasks\n\n暂无后台任务。"
  }

  return [
    "# Background Tasks",
    "",
    ...tasks.map((task) => {
      return `- ${task.id} [${task.status}] cwd=${task.cwd} cmd=${[
        task.command,
        ...task.args,
      ].join(" ")}`
    }),
  ].join("\n")
}

function renderCostSummary(stats: AggregatedStats): string {
  if (stats.totals.totalTokens === 0 && stats.totals.cost === 0) {
    return "# Cost\n\n暂无智能体费用数据。"
  }

  const { totals } = stats
  const lines = [
    "# Cost",
    "",
    "## 汇总",
    `- Input: ${totals.input.toLocaleString()}`,
    `- Output: ${totals.output.toLocaleString()}`,
  ]
  if (totals.cacheRead > 0) {
    lines.push(`- Cache Read: ${totals.cacheRead.toLocaleString()}`)
  }
  if (totals.cacheWrite > 0) {
    lines.push(`- Cache Write: ${totals.cacheWrite.toLocaleString()}`)
  }
  lines.push(
    `- Total Tokens: ${totals.totalTokens.toLocaleString()}`,
    `- Cost: $${totals.cost.toFixed(4)}`,
  )

  if (stats.agents.length > 1) {
    lines.push("", "## 明细")
    for (const agent of stats.agents) {
      const cost = agent.cost > 0 ? `$${agent.cost.toFixed(4)}` : "-"
      const cacheParts: string[] = []
      if (agent.tokens.cacheRead > 0) cacheParts.push(`cr=${agent.tokens.cacheRead.toLocaleString()}`)
      if (agent.tokens.cacheWrite > 0) cacheParts.push(`cw=${agent.tokens.cacheWrite.toLocaleString()}`)
      const cacheStr = cacheParts.length > 0 ? ` ${cacheParts.join(" ")}` : ""
      lines.push(
        `- ${agent.id} [${agent.status}] input=${agent.tokens.input.toLocaleString()} output=${agent.tokens.output.toLocaleString()}${cacheStr} cost=${cost}`,
      )
    }
  }

  return lines.join("\n")
}

async function renderMemory(manager: AgentManager): Promise<string> {
  const memoryDir = join(manager.workspace, ".blade", "memory", manager.userId)
  const memoryIndexPath = join(memoryDir, "MEMORY.md")
  const [files, memoryIndex] = await Promise.all([
    listFiles(memoryDir),
    readOptionalFile(memoryIndexPath),
  ])

  return [
    "# Memory",
    "",
    `- dir: ${memoryDir}`,
    "",
    "## files",
    ...(files.length > 0 ? files.map((file) => `- ${file}`) : ["- (empty)"]),
    "",
    "## MEMORY.md",
    "```text",
    memoryIndex ?? "(missing)",
    "```",
  ].join("\n")
}

async function listFiles(dirPath: string): Promise<string[]> {
  try {
    return (await readdir(dirPath)).sort()
  } catch {
    return []
  }
}

async function readOptionalFile(filePath: string): Promise<string | undefined> {
  try {
    await access(filePath, fsConstants.F_OK)
    return await readFile(filePath, "utf8")
  } catch {
    return undefined
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message)
  process.exit(1)
})
