import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { Type, type Static } from "@sinclair/typebox"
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
  status: PlanStepStatus
  agentId?: string
  dependsOn: string[]
}

const WritePlanStepSchema = Type.Object({
  id: Type.String({ description: "步骤的唯一标识符" }),
  title: Type.String({ description: "步骤标题" }),
  skill: Type.String({ description: "步骤关联的技能名称" }),
  depends_on: Type.Optional(Type.Array(Type.String(), { description: "依赖的步骤 id 列表" })),
})

const WRITE_PLAN_PARAMETERS = Type.Object({
  steps: Type.Array(WritePlanStepSchema, {
    minItems: 1,
    description: "计划步骤列表，至少包含一个步骤",
  }),
})

type WritePlanInput = Static<typeof WRITE_PLAN_PARAMETERS>
type WritePlanDetails = { errors?: string[]; steps?: number }
type ConfirmPlanDetails = { phase: PlanModePhase; error?: string; ready_steps?: string[] }

interface CreatePlanModeExtensionOptions {
  workspace: string
}

const PLAN_STATE_ENTRY = "plan-mode-state"
const PLAN_SUMMARY_MESSAGE = "plan-mode-summary"
const CONFIRM_PLAN_PARAMETERS = Type.Object({})
const PLANNING_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "ls",
  "search_skills",
  "get_skill_content",
  "write_plan",
  "confirm_plan",
]

export class PlanTracker {
  #steps: PlanStep[] = []

  setSteps(steps: PlanStep[]): void {
    this.#steps = steps
  }

  async loadFromFile(planPath: string): Promise<void> {
    const content = await readFile(planPath, "utf8")
    const parsed = parseYaml.parse(content) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.steps)) {
      this.#steps = []
      return
    }
    this.#steps = parsed.steps
      .filter(
        (step: unknown): step is Record<string, unknown> =>
          isRecord(step) &&
          typeof step.id === "string" &&
          typeof step.title === "string" &&
          typeof step.skill === "string",
      )
      .map((step) => ({
        id: step.id as string,
        title: step.title as string,
        skill: step.skill as string,
        status: normalizeStatus(step.status as string | undefined),
        agentId: undefined,
        dependsOn: Array.isArray(step.depends_on)
          ? step.depends_on.filter((item): item is string => typeof item === "string")
          : [],
      }))
  }

  // TODO: 目前未被调用 — 未来需在 spawn_agent 生命周期钩子中集成，自动更新步骤状态
  updateStep(id: string, status: PlanStepStatus, agentId?: string): void {
    const step = this.#steps.find((candidate) => candidate.id === id)
    if (!step) {
      return
    }
    step.status = status
    if (agentId) {
      step.agentId = agentId
    }
  }

  getReadySteps(): PlanStep[] {
    const completed = new Set(
      this.#steps.filter((step) => step.status === "completed").map((step) => step.id),
    )
    return this.#steps
      .filter((step) => step.status === "pending")
      .filter((step) => step.dependsOn.every((dependency) => completed.has(dependency)))
      .map(clonePlanStep)
  }

  getAllSteps(): PlanStep[] {
    return this.#steps.map(clonePlanStep)
  }

  clear(): void {
    this.#steps = []
  }
}

export function createPlanModeExtension(
  options: CreatePlanModeExtensionOptions,
): ExtensionFactory {
  return (pi) => {
    const planPath = join(options.workspace, "plan.yaml")
    const tracker = new PlanTracker()
    let phase: PlanModePhase = "planning"
    let executionToolNames: string[] = []

    const captureExecutionTools = (toolNames: string[]): void => {
      if (toolNames.length === 0) {
        return
      }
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
      if (!ctx.hasUI) {
        return
      }
      await refreshTracker()
      const steps = tracker.getAllSteps()
      const completed = steps.filter((step) => step.status === "completed").length
      const total = steps.length
      const phaseLabel = phase === "planning" ? "plan" : "exec"
      const progress = total > 0 ? ` ${completed}/${total}` : ""
      ctx.ui.setStatus("plan-mode", `${phaseLabel}${progress}`)
    }

    const renderPlanSummary = (): string => {
      const steps = tracker.getAllSteps()
      if (steps.length === 0) {
        return `# Plan\n\n- phase: ${phase}\n- plan.yaml: 未找到或为空`
      }

      const ready = new Set(tracker.getReadySteps().map((step) => step.id))
      const lines = steps.map((step) => {
        const marker = statusMarker(step.status)
        const readyLabel = ready.has(step.id) ? " ready" : ""
        const deps =
          step.dependsOn.length > 0 ? ` deps=${step.dependsOn.join(",")}` : ""
        const agent = step.agentId ? ` agent=${step.agentId}` : ""
        return `- ${marker} [${step.id}] ${step.title} <${step.skill}>${deps}${agent}${readyLabel}`
      })

      return [`# Plan`, "", `- phase: ${phase}`, ...lines].join("\n")
    }

    pi.registerTool({
      name: "write_plan",
      label: "写入计划",
      description: "将计划步骤写入 plan.yaml。每个步骤需要 id、title、skill，可选 depends_on 声明依赖。",
      parameters: WRITE_PLAN_PARAMETERS,
      async execute(
        _toolCallId,
        params: WritePlanInput,
      ): Promise<AgentToolResult<WritePlanDetails>> {
        // 校验空字符串和重复 id
        const errors: string[] = []
        const seenIds = new Set<string>()
        for (const [i, step] of params.steps.entries()) {
          for (const field of ["id", "title", "skill"] as const) {
            if (!step[field].trim()) {
              errors.push(`steps[${i}].${field} 不能为空`)
            }
          }
          if (seenIds.has(step.id)) {
            errors.push(`steps[${i}].id "${step.id}" 重复`)
          }
          seenIds.add(step.id)

          if (step.depends_on) {
            for (const dep of step.depends_on) {
              if (!params.steps.some((s) => s.id === dep)) {
                errors.push(`steps[${i}].depends_on 引用了不存在的步骤 "${dep}"`)
              }
            }
          }
        }
        if (errors.length > 0) {
          return {
            content: [{ type: "text", text: `计划校验失败：\n${errors.map((e) => `  - ${e}`).join("\n")}` }],
            details: { errors },
          }
        }

        const steps: PlanStep[] = params.steps.map((step) => ({
          id: step.id,
          title: step.title,
          skill: step.skill,
          status: "pending" as const,
          dependsOn: step.depends_on ?? [],
        }))

        const yamlContent = parseYaml.stringify({
          steps: params.steps.map((step) => ({
            id: step.id,
            title: step.title,
            skill: step.skill,
            status: "pending",
            ...(step.depends_on && step.depends_on.length > 0
              ? { depends_on: step.depends_on }
              : {}),
          })),
        })

        await writeFile(planPath, yamlContent, "utf8")
        tracker.setSteps(steps)

        const summary = steps
          .map((step) => {
            const deps = step.dependsOn.length > 0 ? ` (deps: ${step.dependsOn.join(", ")})` : ""
            return `  - [${step.id}] ${step.title} <${step.skill}>${deps}`
          })
          .join("\n")

        return {
          content: [
            {
              type: "text",
              text: `已写入 ${steps.length} 个步骤到 plan.yaml：\n${summary}`,
            },
          ],
          details: { steps: steps.length },
        }
      },
    })

    pi.registerTool({
      name: "confirm_plan",
      label: "确认计划",
      description: "确认 plan.yaml 已准备完成，并切换到执行阶段。请先使用 write_plan 写入计划。",
      parameters: CONFIRM_PLAN_PARAMETERS,
      async execute(_toolCallId, _params): Promise<AgentToolResult<ConfirmPlanDetails>> {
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

        phase = "executing"
        const planOnlyTools = new Set(["confirm_plan", "write_plan"])
        const nextTools = executionToolNames.filter((toolName) => !planOnlyTools.has(toolName))
        if (nextTools.length > 0) {
          pi.setActiveTools(nextTools)
        }
        persistState()

        return {
          content: [{ type: "text", text: "已切换到执行阶段。" }],
          details: {
            phase,
            ready_steps: tracker.getReadySteps().map((step) => step.id),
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
              "完成后调用 confirm_plan 切换到执行阶段。",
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
      if (phase !== "planning") {
        return
      }
      if (PLANNING_TOOL_NAMES.includes(event.toolName)) {
        return
      }
      return {
        block: true,
        reason: `规划阶段禁止使用工具: ${event.toolName}`,
      }
    })

    pi.on("turn_end", async (_event, ctx) => {
      await updateUi(ctx)
    })
  }
}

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
