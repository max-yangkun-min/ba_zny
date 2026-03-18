import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { Type } from "@sinclair/typebox"
import parseYaml from "yaml"

import type {
  PiExtensionContext as ExtensionContext,
  PiExtensionFactory as ExtensionFactory,
} from "./pi-shim.js"
import { isRecord, readString } from "./utils.js"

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

interface PlanFile {
  steps?: unknown[]
}

interface CreatePlanModeExtensionOptions {
  workspace: string
}

const PLAN_STATE_ENTRY = "plan-mode-state"
const PLAN_SUMMARY_MESSAGE = "plan-mode-summary"
const CONFIRM_PLAN_PARAMETERS = Type.Object({})
const PLANNING_TOOL_NAMES = [
  "read",
  "write",
  "grep",
  "find",
  "ls",
  "search_skills",
  "get_skill_content",
  "confirm_plan",
]

export class PlanTracker {
  #steps: PlanStep[] = []

  async loadFromFile(planPath: string): Promise<void> {
    const content = await readFile(planPath, "utf8")
    const parsed = parseYaml.parse(content) as PlanFile | null
    const rawSteps = Array.isArray(parsed?.steps) ? parsed.steps : []
    this.#steps = rawSteps
      .map((step) => normalizePlanStep(step))
      .filter((step): step is PlanStep => step !== null)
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

    const refreshTracker = async (): Promise<void> => {
      try {
        await tracker.loadFromFile(planPath)
      } catch {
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
      name: "confirm_plan",
      label: "确认计划",
      description: "确认 plan.yaml 已准备完成，并切换到执行阶段。",
      parameters: CONFIRM_PLAN_PARAMETERS,
      async execute() {
        await refreshTracker()
        if (tracker.getAllSteps().length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "plan.yaml 缺失、为空或无法解析，无法切换到执行阶段。",
              },
            ],
            details: { phase },
          }
        }

        phase = "executing"
        const nextTools = executionToolNames.filter((toolName) => toolName !== "confirm_plan")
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
        .filter((entry) => entry.type === "custom" && entry.customType === PLAN_STATE_ENTRY)
        .at(-1) as { data?: { phase?: PlanModePhase } } | undefined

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
              "只允许使用只读工具，以及 search_skills、get_skill_content、confirm_plan。",
              "先分析任务与技能，再把计划写入 plan.yaml。",
              "完成后调用 confirm_plan 切换到执行阶段。",
            ].join("\n"),
            display: false,
          },
        }
      }

      if (executionToolNames.length > 0) {
        pi.setActiveTools(executionToolNames.filter((toolName) => toolName !== "confirm_plan"))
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

function normalizePlanStep(step: unknown): PlanStep | null {
  if (!isRecord(step)) {
    return null
  }

  const id = readString(step, "id")
  const title = readString(step, "title")
  const skill = readString(step, "skill")
  if (!id || !title || !skill) {
    return null
  }

  return {
    id,
    title,
    skill,
    status: normalizeStatus(readString(step, "status")),
    agentId: readString(step, "agentId") ?? readString(step, "agent_id"),
    dependsOn: normalizeDependsOn(
      step.depends_on ?? step.dependsOn ?? step.dependencies,
    ),
  }
}

function normalizeDependsOn(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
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

