import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import parseYaml from "yaml"

import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  CustomEntry,
  ExtensionContext,
  ExtensionFactory,
  ToolDefinition,
} from "./pi-shim.js"
import { downloadSkill as downloadSkillToSession, skillsDir, unsanitizeSkillId } from "./skill-downloader.js"
import type { SkillClient } from "./skill-client.js"
import { isRecord } from "./utils.js"

export type PlanStepStatus = "pending" | "running" | "completed" | "failed"
export type PlanModePhase = "planning" | "executing"

export interface PlanStep {
  id: string
  title: string
  skill: string
  skillId?: string
  description?: string
  status: PlanStepStatus
  agentId?: string
  dependsOn: string[]
  steps: PlanStep[]
}

export interface PlanData {
  title: string
  description?: string
  steps: PlanStep[]
}

// --- YAML 校验 ---

function validatePlanYaml(parsed: unknown): { data?: PlanData; errors: string[] } {
  const errors: string[] = []

  if (!isRecord(parsed)) {
    return { errors: ["YAML 顶层必须是一个对象"] }
  }

  if (typeof parsed.title !== "string" || !parsed.title.trim()) {
    errors.push("缺少顶层 title 字段（非空字符串）")
  }

  if (parsed.description !== undefined && typeof parsed.description !== "string") {
    errors.push("顶层 description 必须是字符串")
  }

  if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    errors.push("缺少 steps 数组或 steps 为空")
    return { errors }
  }

  const allIds = new Set<string>()
  const collectIds = (steps: unknown[]): void => {
    for (const step of steps) {
      if (isRecord(step) && typeof step.id === "string") {
        allIds.add(step.id)
      }
      if (isRecord(step) && Array.isArray(step.steps)) {
        collectIds(step.steps)
      }
    }
  }
  collectIds(parsed.steps)

  const validateSteps = (steps: unknown[], path: string): PlanStep[] => {
    const result: PlanStep[] = []
    for (const [i, raw] of steps.entries()) {
      const prefix = `${path}[${i}]`
      if (!isRecord(raw)) {
        errors.push(`${prefix} 必须是对象`)
        continue
      }

      if (typeof raw.id !== "string" || !raw.id.trim()) {
        errors.push(`${prefix}.id 缺失或为空`)
      }

      if (typeof raw.title !== "string" || !raw.title.trim()) {
        errors.push(`${prefix}.title 缺失或为空`)
      }

      if (typeof raw.skill !== "string" || !raw.skill.trim()) {
        errors.push(`${prefix}.skill 缺失或为空`)
      }

      if (typeof raw.skill_id !== "string" || !raw.skill_id.trim()) {
        errors.push(`${prefix}.skill_id 缺失或为空，必须填写 org/skill-name 格式的技能 ID`)
      } else if (!raw.skill_id.includes("/")) {
        errors.push(
          `${prefix}.skill_id 格式错误："${raw.skill_id}"，必须是 org/skill-name 格式（例如 ships/航母编队多轴反舰饱和打击）`,
        )
      }

      if (raw.description !== undefined && typeof raw.description !== "string") {
        errors.push(`${prefix}.description 必须是字符串`)
      }

      const dependsOn: string[] = []
      if (raw.depends_on !== undefined) {
        if (!Array.isArray(raw.depends_on)) {
          errors.push(`${prefix}.depends_on 必须是数组`)
        } else {
          for (const dep of raw.depends_on) {
            if (typeof dep !== "string") {
              errors.push(`${prefix}.depends_on 中包含非字符串元素`)
            } else if (!allIds.has(dep)) {
              errors.push(`${prefix}.depends_on 引用了不存在的步骤 "${dep}"`)
            } else {
              dependsOn.push(dep)
            }
          }
        }
      }

      let childSteps: PlanStep[] = []
      if (raw.steps !== undefined) {
        if (!Array.isArray(raw.steps)) {
          errors.push(`${prefix}.steps 必须是数组`)
        } else {
          childSteps = validateSteps(raw.steps, `${prefix}.steps`)
        }
      }

      result.push({
        id: (typeof raw.id === "string" ? raw.id : ""),
        title: (typeof raw.title === "string" ? raw.title : ""),
        skill: (typeof raw.skill === "string" ? raw.skill : ""),
        skillId: typeof raw.skill_id === "string" ? raw.skill_id : undefined,
        description: typeof raw.description === "string" ? raw.description : undefined,
        status: normalizeStatus(typeof raw.status === "string" ? raw.status : undefined),
        dependsOn,
        steps: childSteps,
      })
    }
    return result
  }

  // 检查 id 重复
  const seenIds = new Set<string>()
  const checkDuplicateIds = (steps: unknown[], path: string): void => {
    for (const [i, raw] of steps.entries()) {
      if (!isRecord(raw)) continue
      const id = raw.id
      if (typeof id === "string" && id.trim()) {
        if (seenIds.has(id)) {
          errors.push(`${path}[${i}].id "${id}" 重复`)
        }
        seenIds.add(id)
      }
      if (Array.isArray(raw.steps)) {
        checkDuplicateIds(raw.steps, `${path}[${i}].steps`)
      }
    }
  }
  checkDuplicateIds(parsed.steps, "steps")

  const steps = validateSteps(parsed.steps, "steps")

  if (errors.length > 0) {
    return { errors }
  }

  return {
    data: {
      title: parsed.title as string,
      description: typeof parsed.description === "string" ? parsed.description : undefined,
      steps,
    },
    errors: [],
  }
}

// --- PlanTracker ---

function flattenSteps(steps: PlanStep[]): PlanStep[] {
  const result: PlanStep[] = []
  for (const step of steps) {
    result.push(step)
    if (step.steps.length > 0) {
      result.push(...flattenSteps(step.steps))
    }
  }
  return result
}

export class PlanTracker {
  #data: PlanData = { title: "", steps: [] }

  setData(data: PlanData): void {
    this.#data = data
  }

  getData(): PlanData {
    return this.#data
  }

  async loadFromFile(planPath: string): Promise<void> {
    const content = await readFile(planPath, "utf8")
    const parsed = parseYaml.parse(content) as unknown
    const { data } = validatePlanYaml(parsed)
    if (data) {
      this.#data = data
    } else {
      this.#data = { title: "", steps: [] }
    }
  }

  // TODO: 目前未被调用 — 未来需在 spawn_agent 生命周期钩子中集成，自动更新步骤状态
  updateStep(id: string, status: PlanStepStatus, agentId?: string): void {
    const step = flattenSteps(this.#data.steps).find((s) => s.id === id)
    if (!step) return
    step.status = status
    if (agentId) step.agentId = agentId
  }

  getReadySteps(): PlanStep[] {
    const all = flattenSteps(this.#data.steps)
    const completed = new Set(all.filter((s) => s.status === "completed").map((s) => s.id))
    return all
      .filter((s) => s.status === "pending")
      .filter((s) => s.dependsOn.every((dep) => completed.has(dep)))
      .map(clonePlanStep)
  }

  getAllSteps(): PlanStep[] {
    return flattenSteps(this.#data.steps).map(clonePlanStep)
  }

  clear(): void {
    this.#data = { title: "", steps: [] }
  }
}

// --- write_plan tool parameters ---

const WRITE_PLAN_PARAMETERS = {
  type: "object",
  properties: {
    yaml_content: {
      type: "string",
      description: `plan.yaml 的完整 YAML 内容。格式示例：

title: 计划标题
description: 计划描述（可选）
steps:
  - id: step1
    title: 步骤标题
    skill: 关联技能名称
    skill_id: org/skill-name  # 必填，org/skill-name 格式，用于 confirm_plan 自动下载
    description: 步骤描述（可选）
    depends_on: []  # 可选，依赖的步骤 id 列表
    steps:          # 可选，子步骤（递归嵌套）
      - id: step1_1
        title: 子步骤标题
        skill: 关联技能名称
        skill_id: org/child-skill-name

每个步骤必须有 id、title、skill、skill_id。id 在所有层级中必须唯一。skill_id 必须是 org/skill-name 格式。`,
    },
  },
  required: ["yaml_content"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

type WritePlanInput = { yaml_content: string }
type WritePlanDetails = { errors?: string[]; stepCount?: number }
type ConfirmPlanDetails = {
  phase: PlanModePhase
  error?: string
  ready_steps?: string[]
  warnings?: string[]
}

interface CreatePlanModeExtensionOptions {
  workspace: string
  sessionDir: string
  skillClient: SkillClient
  onPhaseChange?: (phase: PlanModePhase, taskCount?: number) => void
}

const PLAN_STATE_ENTRY = "plan-mode-state"
const PLAN_SUMMARY_MESSAGE = "plan-mode-summary"
const PLAN_PHASE_MESSAGE_TYPES = ["plan-mode-planning", "plan-mode-executing"] as const
const PLAN_TRANSIENT_MESSAGE_TYPES = new Set([
  "plan-confirm-steer",
])
const CONFIRM_PLAN_PARAMETERS = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]
const PLANNING_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "ls",
  "search_skills",
  "get_skill_content",
  "askUserQuestion",
  "write_plan",
  "confirm_plan",
]

export function createPlanModeExtension(
  options: CreatePlanModeExtensionOptions,
): ExtensionFactory {
  return (pi) => {
    const planPath = join(options.workspace, "plan.yaml")
    const tracker = new PlanTracker()
    let phase: PlanModePhase = "planning"
    let executingToolNames: string[] = []
    let downloadedSkillIds: string[] = []
    const persistState = (): void => {
      pi.appendEntry(PLAN_STATE_ENTRY, { phase })
    }
    const syncExecutingToolNames = (): string[] => {
      const planOnlyTools = new Set(["confirm_plan", "write_plan"])
      executingToolNames = pi
        .getAllTools()
        .map((t) => t.name)
        .filter((toolName) => !planOnlyTools.has(toolName))
      return executingToolNames
    }

    const setExecutingPhase = (taskCount?: number): void => {
      phase = "executing"
      pi.setActiveTools(syncExecutingToolNames())
      persistState()
      options.onPhaseChange?.(phase, taskCount)
    }

    let pendingExecutionStart = false
    let lastLoadError: string | undefined

    const refreshTracker = async (): Promise<void> => {
      try {
        await tracker.loadFromFile(planPath)
        lastLoadError = undefined
      } catch (error) {
        lastLoadError = error instanceof Error ? error.message : "plan.yaml 文件不存在或无法读取"
        tracker.clear()
      }
    }

    const updateUi = async (ctx: ExtensionContext): Promise<void> => {
      if (!ctx.hasUI) return
      await refreshTracker()
      const steps = tracker.getAllSteps()
      const completed = steps.filter((s) => s.status === "completed").length
      const total = steps.length
      const phaseLabel = phase === "planning" ? "plan" : "exec"
      const progress = total > 0 ? ` ${completed}/${total}` : ""
      ctx.ui.setStatus("plan-mode", `${phaseLabel}${progress}`)
    }

    const renderPlanSummary = (): string => {
      const data = tracker.getData()
      if (data.steps.length === 0) {
        return `# Plan\n\n- phase: ${phase}\n- plan.yaml: 未找到或为空`
      }

      const ready = new Set(tracker.getReadySteps().map((s) => s.id))

        const renderSteps = (steps: PlanStep[], indent: number): string[] => {
          const lines: string[] = []
          const prefix = "  ".repeat(indent)
          for (const step of steps) {
            const marker = statusMarker(step.status)
            const readyLabel = ready.has(step.id) ? " ready" : ""
            const deps = step.dependsOn.length > 0 ? ` deps=${step.dependsOn.join(",")}` : ""
            const agent = step.agentId ? ` agent=${step.agentId}` : ""
            const skillId = step.skillId ? ` skill_id=${step.skillId}` : ""
            lines.push(
              `${prefix}- ${marker} [${step.id}] ${step.title} <${step.skill}>${skillId}${deps}${agent}${readyLabel}`,
            )
            if (step.steps.length > 0) {
              lines.push(...renderSteps(step.steps, indent + 1))
            }
          }
        return lines
      }

      const titleLine = data.title ? `# ${data.title}` : "# Plan"
      const descLine = data.description ? `\n${data.description}` : ""
      const lines = renderSteps(data.steps, 0)

      return [titleLine, descLine, "", `- phase: ${phase}`, ...lines].join("\n")
    }

    pi.registerTool({
      name: "write_plan",
      label: "写入计划",
      description: "将计划写入 plan.yaml。传入完整的 YAML 字符串，支持嵌套步骤结构。",
      parameters: WRITE_PLAN_PARAMETERS,
      async execute(
        _toolCallId,
        params: WritePlanInput,
      ): Promise<AgentToolResult<WritePlanDetails>> {
        let parsed: unknown
        try {
          parsed = parseYaml.parse(params.yaml_content)
        } catch (e) {
          const msg = e instanceof Error ? e.message : "未知解析错误"
          return {
            content: [{ type: "text", text: `YAML 语法错误：${msg}` }],
            details: { errors: [msg] },
          }
        }

        const { data, errors } = validatePlanYaml(parsed)
        if (errors.length > 0 || !data) {
          return {
            content: [{ type: "text", text: `计划校验失败：\n${errors.map((e) => `  - ${e}`).join("\n")}` }],
            details: { errors },
          }
        }

        // 写入时将所有步骤的 status 强制设为 pending
        const resetStatus = (steps: PlanStep[]): void => {
          for (const step of steps) {
            step.status = "pending"
            resetStatus(step.steps)
          }
        }
        resetStatus(data.steps)

        await writeFile(planPath, params.yaml_content, "utf8")
        tracker.setData(data)

        const allSteps = flattenSteps(data.steps)
        const summary = renderStepTree(data.steps, 0)

        return {
          content: [
            {
              type: "text",
              text: `已写入计划「${data.title}」到 plan.yaml（${allSteps.length} 个步骤）：\n${summary}`,
            },
          ],
          details: { stepCount: allSteps.length },
        }
      },
    })

    pi.registerTool({
      name: "confirm_plan",
      label: "确认计划",
      description: "展示当前计划并让用户确认或提出修改意见。请先使用 write_plan 写入计划。",
      parameters: CONFIRM_PLAN_PARAMETERS,
      async execute(
        _toolCallId: string,
        _params: Record<string, never>,
        signal: AbortSignal | undefined,
        _onUpdate: AgentToolUpdateCallback<ConfirmPlanDetails> | undefined,
        ctx: ExtensionContext,
      ): Promise<AgentToolResult<ConfirmPlanDetails>> {
        await refreshTracker()
        if (tracker.getAllSteps().length === 0) {
          const reason = lastLoadError ?? "plan.yaml 为空或不存在"
          return {
            content: [
              {
                type: "text",
                text: `${reason}。请先使用 write_plan 工具写入计划步骤。`,
              },
            ],
            details: { phase, error: lastLoadError },
          }
        }

        const data = tracker.getData()
        const visualization = formatPlanNumbered(data.steps)
        const planText = [
          data.title ? `**${data.title}**` : "计划",
          data.description ? `\n${data.description}` : "",
          "",
          visualization,
        ].join("\n")

        if (!ctx.hasUI) {
          // 非交互模式（print/json）下无法展示选择 UI，返回计划文本供调用方检查
          return {
            content: [
              {
                type: "text",
                text: `${planText}\n\n当前为非交互模式，无法展示确认 UI。`,
              },
            ],
            details: { phase },
          }
        }

        pi.sendMessage(
          {
            customType: PLAN_SUMMARY_MESSAGE,
            content: planText,
            display: true,
          },
          { triggerTurn: false },
        )

        // signal abort 时 select/input 返回 undefined；
        // 若是 signal 触发的取消，直接 throw 让上层中止 agent loop
        const selection = await ctx.ui.select(
          "确认计划",
          ["确认并进入执行阶段", "输入修改意见"],
          { signal },
        )

        if (signal?.aborted) {
          throw new DOMException("confirm_plan aborted", "AbortError")
        }

        if (selection === "确认并进入执行阶段") {
          const autoDownload = await downloadPlanSkills(data.steps, options.skillClient, options.sessionDir).catch(
            (error) => ({
              downloaded: [],
              skipped: [],
              failed: [],
              warnings: [
                error instanceof Error ? `自动下载阶段发生异常：${error.message}` : `自动下载阶段发生异常：${String(error)}`,
              ],
            }),
          )
          downloadedSkillIds = mergeSkillIds(downloadedSkillIds, [...autoDownload.downloaded, ...autoDownload.skipped])
          setExecutingPhase(tracker.getAllSteps().length)
          await updateUi(ctx)
          const warningText =
            autoDownload.warnings.length > 0
              ? `\n警告：\n- ${autoDownload.warnings.join("\n- ")}`
              : ""
          const skillList =
            downloadedSkillIds.length > 0
              ? `\n已下载技能：${downloadedSkillIds.join("、")}\n请使用 list_skill_tools 查看各技能的可用工具。`
              : ""

          // steer：引导模型结束当前轮（mid-turn setActiveTools 对当前 runLoop 不生效）
          // 不使用 followUp：followUp 在同一个 runLoop 内执行，tools context 不会刷新
          // 改为在 agent_end 事件中通过 sendUserMessage 触发全新的 prompt 循环
          pi.sendMessage(
            {
              customType: "plan-confirm-steer",
              content:
                "计划已确认，工具集正在切换。请直接结束本轮回复，不要调用任何工具。执行将在下一轮自动开始。",
              display: false,
            },
            { deliverAs: "steer" },
          )
          pendingExecutionStart = true

          return {
            content: [
              {
                type: "text",
                text: `用户已确认计划，已切换到执行阶段。${skillList}${warningText}`,
              },
            ],
            details: {
              phase,
              ready_steps: tracker.getReadySteps().map((s) => s.id),
              warnings: autoDownload.warnings,
            },
          }
        }

        if (selection === "输入修改意见") {
          const feedback = await ctx.ui.input("请输入修改意见", undefined, { signal })
          if (signal?.aborted) {
            throw new DOMException("confirm_plan aborted", "AbortError")
          }
          const trimmedFeedback = feedback?.trim()
          if (trimmedFeedback) {
            return {
              content: [{ type: "text", text: `用户要求修改计划：${trimmedFeedback}` }],
              details: { phase },
            }
          }

          return {
            content: [
              {
                type: "text",
                text: "修改已取消，保持规划阶段。",
              },
            ],
            details: { phase },
          }
        }

        return {
          content: [{ type: "text", text: "用户取消确认，保持规划阶段。" }],
          details: { phase },
        }
      },
    })

    pi.registerCommand("plan", {
      description: "查看当前 plan.yaml 状态",
      handler: async (_args, ctx) => {
        await refreshTracker()
        await updateUi(ctx)
        pi.sendMessage(
          {
            customType: PLAN_SUMMARY_MESSAGE,
            content: renderPlanSummary(),
            display: true,
          },
          { triggerTurn: false },
        )
      },
    })

    pi.on("session_start", async (_event, ctx) => {
      syncExecutingToolNames()

      const planStateEntry = ctx.sessionManager
        .getEntries()
        .filter(
          (
            entry,
          ): entry is CustomEntry<{ phase?: PlanModePhase }> =>
            entry.type === "custom" && entry.customType === PLAN_STATE_ENTRY,
        )
        .at(-1)

      if (planStateEntry?.data?.phase === "executing") {
        phase = "executing"
        downloadedSkillIds = await scanDownloadedSkills(options.sessionDir)
      }

      options.onPhaseChange?.(phase)
      await updateUi(ctx)
    })

    pi.on("before_agent_start", async (_event, ctx) => {


      if (phase === "planning") {
        pi.setActiveTools(PLANNING_TOOL_NAMES)
        persistState()
        options.onPhaseChange?.(phase)
        await updateUi(ctx)
        return {
          message: {
            customType: "plan-mode-planning",
            content: [
              "你当前处于规划阶段。",
              "只允许使用只读工具，以及 search_skills、get_skill_content。",
              "先分析任务与技能，再使用 write_plan 工具写入计划。",
              "规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。",
              "调用 confirm_plan 会展示计划并让用户选择确认或修改。",
              "如果用户要求修改，根据反馈使用 write_plan 修改后重新调用 confirm_plan。",
            ].join("\n"),
            display: false,
          },
        }
      }

      {
        pi.setActiveTools(executingToolNames.length > 0 ? executingToolNames : syncExecutingToolNames())
      }
      persistState()
      options.onPhaseChange?.(phase)
      await updateUi(ctx)
      return {
        message: {
          customType: "plan-mode-executing",
          content: [
            "你当前处于执行阶段。根据 plan.yaml 执行任务。",
            "",
            "## 执行技能工具的标准流程（必须遵循）",
            "1. 使用 list_skill_tools(skill_id) 查看技能可用工具列表",
            "2. 使用 get_skill_tool_detail(skill_id, tool_name) 获取工具参数 schema",
            "3. 使用 run_skill_tool(skill_id, tool_name, args) 执行工具",
            "",
            "**禁止**直接读取技能脚本源码来理解参数。",
            "**禁止**用 spawn_agent 来执行单个技能工具。spawn_agent 只用于需要独立工作空间的复杂子任务。",
            "**禁止**用 bash 直接运行技能脚本，除非 run_skill_tool 明确失败。",
          ].join("\n"),
          display: false,
        },
      }
    })

    pi.on("tool_call", async (event) => {
      if (phase !== "planning") return
      if (PLANNING_TOOL_NAMES.includes(event.toolName)) return
      return {
        block: true,
        reason: `规划阶段禁止使用工具: ${event.toolName}`,
      }
    })

    pi.on("turn_end", async (_event, ctx) => {
      await updateUi(ctx)
    })

    // agent_end 在 runLoop 结束后触发，此时 isStreaming=false
    // 通过 sendUserMessage 发起全新的 prompt 循环，before_agent_start 会设置正确的执行工具集
    pi.on("agent_end", async (event) => {
      if (!pendingExecutionStart) return
      pendingExecutionStart = false
      // 如果用户 abort 了当前轮（ESC / chat:stop），不要自动启动执行
      const lastMsg = event.messages.at(-1)
      if (lastMsg?.role === "assistant" && (lastMsg as { stopReason?: string }).stopReason === "aborted") return
      pi.sendUserMessage(buildExecutionStartMessage(downloadedSkillIds))
    })

    // 过滤旧阶段消息、计划快照和一次性 steer/followUp 消息，注入当前阶段指令
    pi.on("context", async (event) => {
      const filtered = event.messages.filter((message) => {
        if (message.role !== "custom") return true
        if (message.customType === PLAN_SUMMARY_MESSAGE) return false
        if (PLAN_PHASE_MESSAGE_TYPES.includes(message.customType as (typeof PLAN_PHASE_MESSAGE_TYPES)[number])) return false
        if (PLAN_TRANSIENT_MESSAGE_TYPES.has(message.customType as string)) return false
        return true
      })

      const reminder = buildPhaseReminder(phase, downloadedSkillIds)
      const firstUserIdx = filtered.findIndex((m) => m.role === "user")
      if (firstUserIdx !== -1) {
        filtered[firstUserIdx] = appendReminder(filtered[firstUserIdx], reminder)
      } else {
        // Fallback: compaction 后可能无 user message，追加为独立 custom 消息
        filtered.push({ role: "custom", customType: "plan-phase-reminder", content: reminder } as typeof filtered[number])
      }

      return { messages: filtered }
    })
  }
}

// --- helpers ---

function normalizeStatus(value: string | undefined): PlanStepStatus {
  if (value === "running" || value === "completed" || value === "failed") {
    return value
  }
  return "pending"
}

function clonePlanStep(step: PlanStep): PlanStep {
  return {
    ...step,
    dependsOn: [...step.dependsOn],
    steps: step.steps.map(clonePlanStep),
  }
}

function statusMarker(status: PlanStepStatus): string {
  switch (status) {
    case "completed":
      return "x"
    case "running":
      return ">"
    case "failed":
      return "!"
    default:
      return " "
  }
}

/** Strip leading number prefix from title only if it matches the auto-generated number */
function stripMatchingPrefix(title: string, number: string): string {
  // Escape dots for regex, allow optional trailing dot, then require whitespace
  const escaped = number.replace(/\./g, "\\.").replace(/\\\.$/, "")
  const re = new RegExp(`^${escaped}\\.?\\s+`)
  return title.replace(re, "")
}

function formatPlanNumbered(steps: PlanStep[], prefix = "", depth = 0): string {
  return steps
    .map((step, i) => {
      const number = `${prefix}${i + 1}`
      const indent = "   ".repeat(depth)
      const skillLabel = step.skill ? ` [${step.skill}]` : ""
      const skillIdLabel = step.skillId ? ` (skill_id: ${step.skillId})` : ""
      const title = stripMatchingPrefix(step.title, number)
      const line = `${indent}${number}. ${title}${skillLabel}${skillIdLabel}`
      if (step.steps.length > 0) {
        return `${line}\n${formatPlanNumbered(step.steps, `${number}.`, depth + 1)}`
      }
      return line
    })
    .join("\n")
}

function renderStepTree(steps: PlanStep[], indent: number): string {
  return steps
    .map((step) => {
      const prefix = "  ".repeat(indent)
      const deps = step.dependsOn.length > 0 ? ` (deps: ${step.dependsOn.join(", ")})` : ""
      const skillId = step.skillId ? ` skill_id=${step.skillId}` : ""
      const line = `${prefix}- [${step.id}] ${step.title} <${step.skill}>${skillId}${deps}`
      if (step.steps.length > 0) {
        return `${line}\n${renderStepTree(step.steps, indent + 1)}`
      }
      return line
    })
    .join("\n")
}

async function downloadPlanSkills(
  steps: PlanStep[],
  skillClient: SkillClient,
  sessionDir: string,
): Promise<{
  downloaded: string[]
  skipped: string[]
  failed: string[]
  warnings: string[]
}> {
  const warnings: string[] = []
  const resolved: Array<{ step: PlanStep; skillId?: string }> = []
  for (const step of flattenSteps(steps)) {
    const skillId = resolvePlanStepSkillId(step)
    resolved.push({ step, skillId })
    if (!skillId) {
      warnings.push(`步骤 ${step.id} 未能解析 skill_id（skill=${step.skill}），请确保 skill_id 为 org/skill-name 格式`)
    }
  }

  const skillIds = [...new Set(resolved.flatMap((item) => (item.skillId ? [item.skillId] : [])))]
  const downloaded = new Set<string>()
  const skipped = new Set<string>()
  const failed = new Set<string>()

  const results = await Promise.allSettled(
    skillIds.map(async (skillId) => ({ skillId, result: await downloadSkillToSession(skillClient, sessionDir, skillId) })),
  )

  for (const item of results) {
    if (item.status === "fulfilled") {
      for (const id of item.value.result.downloaded) {
        downloaded.add(id)
      }
      for (const id of item.value.result.skipped) {
        skipped.add(id)
      }
      for (const id of item.value.result.failed) {
        failed.add(id)
      }
      continue
    }

    warnings.push(item.reason instanceof Error ? item.reason.message : String(item.reason))
  }

  for (const id of failed) {
    warnings.push(`技能下载失败：${id}`)
  }

  return {
    downloaded: [...downloaded],
    skipped: [...skipped],
    failed: [...failed],
    warnings: [...new Set(warnings)],
  }
}

function resolvePlanStepSkillId(step: PlanStep): string | undefined {
  if (step.skillId) {
    return step.skillId
  }
  if (step.skill.includes("/")) {
    return step.skill
  }
  return undefined
}

// --- 阶段指令注入 ---

function buildPhaseReminder(phase: PlanModePhase, downloadedSkillIds: string[]): string {
  if (phase === "planning") {
    return [
      "<system-reminder>",
      "你当前处于规划阶段。",
      "只允许使用只读工具，以及 search_skills、get_skill_content。",
      "先分析任务与技能，再使用 write_plan 工具写入计划。",
      "规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。",
      "调用 confirm_plan 会展示计划并让用户选择确认或修改。",
      "如果用户要求修改，根据反馈使用 write_plan 修改后重新调用 confirm_plan。",
      "</system-reminder>",
    ].join("\n")
  }

  const lines = [
    "<system-reminder>",
    "你当前处于执行阶段。根据 plan.yaml 执行任务。",
    "",
  ]

  if (downloadedSkillIds.length > 0) {
    lines.push("## 已下载技能（无需再次下载，可直接使用）")
    for (const id of downloadedSkillIds) {
      lines.push(`- ${id}`)
      lines.push(`  → list_skill_tools("${id}") 查看可用工具`)
    }
    lines.push("")
  }

  lines.push(
    "## 执行技能工具的标准流程（必须遵循）",
    "1. 使用 list_skill_tools(skill_id) 查看技能可用工具列表",
    "2. 使用 get_skill_tool_detail(skill_id, tool_name) 获取工具参数 schema",
    "3. 使用 run_skill_tool(skill_id, tool_name, args) 执行工具",
    "",
    "**禁止**直接读取技能脚本源码来理解参数。",
    "**禁止**用 spawn_agent 来执行单个技能工具。spawn_agent 只用于需要独立工作空间的复杂子任务。",
    "**禁止**用 bash 直接运行技能脚本，除非 run_skill_tool 明确失败。",
    "</system-reminder>",
  )

  return lines.join("\n")
}

function buildExecutionStartMessage(downloadedSkillIds: string[]): string {
  const lines = ["用户已确认计划，开始执行阶段。"]
  if (downloadedSkillIds.length > 0) {
    lines.push(`已下载技能：${downloadedSkillIds.join("、")}`)
    lines.push("请按照计划步骤，使用 list_skill_tools → get_skill_tool_detail → run_skill_tool 的标准流程执行。")
  }
  return lines.join("\n")
}

function appendReminder<T>(message: T, reminder: string): T {
  const msg = message as Record<string, unknown>
  const content = msg.content
  if (typeof content === "string") {
    return { ...message, content: `${content}\n\n${reminder}` }
  }
  if (Array.isArray(content)) {
    return { ...message, content: [...content, { type: "text", text: `\n\n${reminder}` }] }
  }
  return message
}

function mergeSkillIds(existing: string[], added: string[]): string[] {
  return [...new Set([...existing, ...added])]
}

async function scanDownloadedSkills(sessionDir: string): Promise<string[]> {
  try {
    const dir = skillsDir(sessionDir)
    const entries = await readdir(dir)
    return entries
      .filter((name) => !name.startsWith(".") && !name.startsWith("builtin____"))
      .map((name) => unsanitizeSkillId(name))
  } catch {
    return []
  }
}
