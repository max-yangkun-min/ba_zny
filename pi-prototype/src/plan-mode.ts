import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { Type } from "@sinclair/typebox"
import parseYaml from "yaml"

import type {
  AgentToolResult,
  CustomEntry,
  ExtensionContext,
  ExtensionFactory,
} from "./pi-shim.js"
import { isRecord } from "./utils.js"

export type PlanStepStatus = "pending" | "running" | "completed" | "failed"
export type PlanModePhase = "planning" | "executing"

export interface PlanStep {
  id: string
  title: string
  skill: string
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

const WRITE_PLAN_PARAMETERS = Type.Object({
  yaml_content: Type.String({
    description: `plan.yaml 的完整 YAML 内容。格式示例：

title: 计划标题
description: 计划描述（可选）
steps:
  - id: step1
    title: 步骤标题
    skill: 关联技能名称
    description: 步骤描述（可选）
    depends_on: []  # 可选，依赖的步骤 id 列表
    steps:          # 可选，子步骤（递归嵌套）
      - id: step1_1
        title: 子步骤标题
        skill: 关联技能名称

每个步骤必须有 id、title、skill。id 在所有层级中必须唯一。`,
  }),
})

type WritePlanInput = { yaml_content: string }
type WritePlanDetails = { errors?: string[]; stepCount?: number }
type ConfirmPlanInput = { confirmed?: boolean }
type ConfirmPlanDetails = {
  phase: PlanModePhase
  error?: string
  ready_steps?: string[]
  pending_confirmation?: boolean
}

interface CreatePlanModeExtensionOptions {
  workspace: string
}

const PLAN_STATE_ENTRY = "plan-mode-state"
const PLAN_SUMMARY_MESSAGE = "plan-mode-summary"
const CONFIRM_PLAN_PARAMETERS = Type.Object({
  confirmed: Type.Optional(
    Type.Boolean({
      description:
        "用户是否已确认计划。首次调用时不传此参数，系统会返回格式化的计划供用户审阅；用户明确同意后传 true 切换到执行阶段。",
    }),
  ),
})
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
    let executionToolNames: string[] = []
    let planPreviewed = false
    let previewedThisTurn = false

    const captureExecutionTools = (toolNames: string[]): void => {
      if (toolNames.length === 0) return
      executionToolNames = [...new Set([...executionToolNames, ...toolNames])]
    }

    const persistState = (): void => {
      pi.appendEntry(PLAN_STATE_ENTRY, { phase })
    }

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
          lines.push(`${prefix}- ${marker} [${step.id}] ${step.title} <${step.skill}>${deps}${agent}${readyLabel}`)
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
        planPreviewed = false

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
      description:
        "提交计划供用户确认，或在用户确认后切换到执行阶段。" +
        "首次调用（不传 confirmed）会返回格式化的计划，你需要展示给用户并等待确认。" +
        "用户明确同意后，再次调用并传 confirmed: true 切换到执行阶段。" +
        "请先使用 write_plan 写入计划。",
      parameters: CONFIRM_PLAN_PARAMETERS,
      async execute(_toolCallId, params: ConfirmPlanInput): Promise<AgentToolResult<ConfirmPlanDetails>> {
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

        // 首次调用：返回格式化计划供用户审阅
        if (!params.confirmed) {
          const data = tracker.getData()
          const visualization = formatPlanNumbered(data.steps)
          const title = data.title ? `**${data.title}**` : "计划"
          const desc = data.description ? `\n${data.description}\n` : ""
          planPreviewed = true
          previewedThisTurn = true
          return {
            content: [
              {
                type: "text",
                text: [
                  `${title}${desc}`,
                  visualization,
                  "",
                  "请将以上计划展示给用户，等待用户确认。",
                  "用户同意后调用 confirm_plan({ confirmed: true }) 切换到执行阶段。",
                  "用户要求修改则使用 write_plan 修改计划后重新调用 confirm_plan。",
                ].join("\n"),
              },
            ],
            details: { phase, pending_confirmation: true },
          }
        }

        // 防止跳过预览或计划被修改后直接确认
        if (!planPreviewed) {
          return {
            content: [
              {
                type: "text",
                text: "计划尚未展示给用户审阅。请先调用 confirm_plan（不传 confirmed）展示计划，等待用户确认后再调用 confirm_plan({ confirmed: true })。",
              },
            ],
            details: { phase, pending_confirmation: false },
          }
        }

        // 防止同一 turn 内连续调用绕过用户确认
        if (previewedThisTurn) {
          return {
            content: [
              {
                type: "text",
                text: "计划刚刚展示给用户，请等待用户回复后再调用 confirm_plan({ confirmed: true })。",
              },
            ],
            details: { phase, pending_confirmation: true },
          }
        }

        // 用户已确认：切换到执行阶段
        planPreviewed = false
        phase = "executing"
        const planOnlyTools = new Set(["confirm_plan", "write_plan"])
        const nextTools = executionToolNames.filter((toolName) => !planOnlyTools.has(toolName))
        if (nextTools.length > 0) {
          pi.setActiveTools(nextTools)
        }
        persistState()

        return {
          content: [{ type: "text", text: "用户已确认计划，已切换到执行阶段。" }],
          details: {
            phase,
            ready_steps: tracker.getReadySteps().map((s) => s.id),
          },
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
      captureExecutionTools(pi.getAllTools().map((tool) => tool.name))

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
      }

      await updateUi(ctx)
    })

    pi.on("before_agent_start", async (_event, ctx) => {
      captureExecutionTools(pi.getAllTools().map((tool) => tool.name))

      if (phase === "planning") {
        pi.setActiveTools(PLANNING_TOOL_NAMES)
        persistState()
        await updateUi(ctx)
        return {
          message: {
            customType: "plan-mode-planning",
            content: [
              "你当前处于规划阶段。",
              "只允许使用只读工具，以及 search_skills、get_skill_content。",
              "先分析任务与技能，再使用 write_plan 工具写入计划。",
              "规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。",
              "调用 confirm_plan（不传参数）会返回格式化计划供用户审阅。将计划展示给用户，等待用户确认后再调用 confirm_plan({ confirmed: true }) 切换到执行阶段。",
              "如果用户要求修改，使用 write_plan 修改后重新调用 confirm_plan。",
            ].join("\n"),
            display: false,
          },
        }
      }

      if (executionToolNames.length > 0) {
        const planOnlyTools = new Set(["confirm_plan", "write_plan"])
        pi.setActiveTools(executionToolNames.filter((toolName) => !planOnlyTools.has(toolName)))
      }
      persistState()
      await updateUi(ctx)
      return {
        message: {
          customType: "plan-mode-executing",
          content:
            "你当前处于执行阶段。根据 plan.yaml 执行任务，按需更新步骤状态并继续推进。",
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
      previewedThisTurn = false
      await updateUi(ctx)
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
      const title = stripMatchingPrefix(step.title, number)
      const line = `${indent}${number}. ${title}${skillLabel}`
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
      const line = `${prefix}- [${step.id}] ${step.title} <${step.skill}>${deps}`
      if (step.steps.length > 0) {
        return `${line}\n${renderStepTree(step.steps, indent + 1)}`
      }
      return line
    })
    .join("\n")
}
