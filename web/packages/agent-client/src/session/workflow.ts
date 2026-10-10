import type { TurnProjection } from "../schemas/projection"
import { workflowEntriesFromSteps, workflowRunCancelled } from "../shared/projection/workflow"

/**
 * 「工作流运行」的时间线：一次 workflow:run 工具调用执行过程中的步骤与日志。
 *
 * 两个来源，规则固定：
 * - 运行中：服务端流式解析工作流 stdout 后推送的 `workflow:run:start` / `workflow:step` /
 *   `workflow:log` / `workflow:run:end` 原始事件（不落盘）；
 * - 工具调用结束后：一律用工具结果里留存的 `[workflow] …` 行重建（落盘，历史也只有这一份）。
 * 这样实时、历史、重连、回放在运行结束后得到同一份时间线。
 */
export type WorkflowRunEntry =
  /** status:步骤终态(done / error / cancelled);落史与直播的终态更新都会带上。 */
  | { kind: "step"; stepId: string; desc: string; stepKind: string; status?: string }
  /** stepId:这行属于哪一步。并行分支的输出不按宣告顺序到达,不能按位置归到上一步。 */
  | { kind: "log"; text: string; stepId?: string }

export interface WorkflowRunState {
  /** 触发它的 workflow:run 工具调用 id。 */
  toolCallId: string
  /** 工作流名（工具参数里的 name）；拿不到时为空串，由界面兜底。 */
  name: string
  status: "running" | "done" | "error" | "cancelled"
  entries: WorkflowRunEntry[]
}

/**
 * workflow:run 工具在 LLM 线上的名字是 `workflow__run`（provider 名与工具名过 LLM 层时用双下划线
 * 拼接），内部锚点是 `workflow:run`。两种都认；不要先归一化工具名，归一化会把两种都变成 `run`。
 */
export function isWorkflowRunToolName(name: string): boolean {
  return name === "workflow:run" || name === "workflow__run"
}

const LOG_PREFIX = "[workflow] "
const STEP_LINE_RE = /^步骤 (\S+?):([\s\S]*)$/
const PARALLEL_SUFFIX_RE = /\(并行 \d+ 分支\)$/
const CHOICE_SUFFIX = "(条件判断)"
const AGENT_SUFFIX = "(子智能体)"

/**
 * 从工具结果里的 `[workflow] …` 行重建步骤时间线，与后端 parse_workflow_log_line 同词表。
 * 非前缀行（最终输出 / traceback）不参与，由界面在外层展示。
 */
export function workflowEntriesFromOutput(output: string): WorkflowRunEntry[] {
  const entries: WorkflowRunEntry[] = []
  for (const line of output.split("\n")) {
    if (!line.startsWith(LOG_PREFIX)) continue
    const body = line.slice(LOG_PREFIX.length)
    const match = STEP_LINE_RE.exec(body)
    if (!match) {
      entries.push({ kind: "log", text: body })
      continue
    }
    let desc = match[2]
    let stepKind = "step"
    if (desc.endsWith(AGENT_SUFFIX)) {
      stepKind = "agent"
      desc = desc.slice(0, -AGENT_SUFFIX.length)
    } else if (desc.endsWith(CHOICE_SUFFIX)) {
      stepKind = "choice"
      desc = desc.slice(0, -CHOICE_SUFFIX.length)
    } else if (PARALLEL_SUFFIX_RE.test(desc)) {
      stepKind = "parallel"
      desc = desc.replace(PARALLEL_SUFFIX_RE, "")
    }
    entries.push({ kind: "step", stepId: match[1], desc: desc.trimEnd(), stepKind })
  }
  return entries
}

/** 运行的标题只从工具参数取：历史没有实时事件，两条路径都用这一个来源。
 * 与 host 起跑时发的 label 同款:「技能「org/x」」,非 main 流程再带「 · 流程 x」。 */
export function workflowNameFromArguments(argumentsJson: string): string {
  try {
    const args = JSON.parse(argumentsJson)
    const skillId = typeof args?.skill_id === "string" ? args.skill_id.trim() : ""
    if (skillId) {
      const flow = typeof args?.flow === "string" ? args.flow.trim() : ""
      return `技能「${skillId}」${flow && flow !== "main" ? ` · 流程 ${flow}` : ""}`
    }
    const name = args?.name
    return typeof name === "string" ? name : ""
  } catch {
    // 参数流式到一半时不是完整 JSON
    return ""
  }
}

const WORKFLOW_EVENT_TYPES = new Set([
  "workflow:run:start",
  "workflow:step",
  "workflow:log",
  "workflow:run:end",
])

export function isWorkflowEvent(type: string): boolean {
  return WORKFLOW_EVENT_TYPES.has(type)
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * 把一条实时 workflow 事件叠加到这次运行的时间线上。`current` 为 undefined 表示还没有这次运行。
 * 返回 null 表示事件不改变时间线。
 *
 * `workflow:run:start` 到达 = 事件流从头开始：重连回放会把整个缓冲（含 start 与全部 step/log）
 * 原样重发，保留旧条目再逐条追加会让时间线每次重连翻一倍；清空重建天然幂等。
 */
export function applyWorkflowEvent(
  current: WorkflowRunState | undefined,
  toolCallId: string,
  type: string,
  payload: Record<string, unknown>,
): WorkflowRunState | null {
  if (type === "workflow:run:start") {
    return { toolCallId, name: current?.name ?? "", status: "running", entries: [] }
  }
  const base: WorkflowRunState = current ?? { toolCallId, name: "", status: "running", entries: [] }
  if (type === "workflow:step") {
    // 步骤落史后 runner 再发一次带终态的 workflow:step:更新已有那一步,不新开一张卡
    const settled = asText(payload.status)
    const stepId = asText(payload.step_id)
    if (stepId && isFinished(settled)) {
      const index = base.entries.findIndex((entry) => entry.kind === "step" && entry.stepId === stepId)
      if (index === -1) return null
      const entries = [...base.entries]
      entries[index] = { ...(entries[index] as Extract<WorkflowRunEntry, { kind: "step" }>), status: settled }
      return { ...base, entries }
    }
    return {
      ...base,
      entries: [
        ...base.entries,
        {
          kind: "step",
          stepId: asText(payload.step_id),
          desc: asText(payload.desc),
          stepKind: asText(payload.kind) || "step",
        },
      ],
    }
  }
  if (type === "workflow:log") {
    const stepId = asText(payload.step_id)
    const entry: WorkflowRunEntry = stepId
      ? { kind: "log", text: asText(payload.text), stepId }
      : { kind: "log", text: asText(payload.text) }
    return { ...base, entries: [...base.entries, entry] }
  }
  if (type === "workflow:run:end") {
    const status = asText(payload.status)
    return {
      ...base,
      status: status === "done" || status === "error" || status === "cancelled" ? status : "done",
    }
  }
  return null
}

function isFinished(status: string): status is "done" | "error" | "cancelled" {
  return status === "done" || status === "error" || status === "cancelled"
}

/**
 * 按当前 turn 列表重建全部工作流运行。
 * - 工具调用已结束：时间线取工具结果，状态取工具状态（与历史同源）；
 * - 仍在运行：保留实时事件累积的时间线（没有时为空）。
 * 只保留当前 turn 列表里还存在的工具调用（rewind 之后旧运行随之消失）。
 */
export function rebuildWorkflowRuns(
  turns: readonly TurnProjection[],
  previous: Readonly<Record<string, WorkflowRunState>>,
): Record<string, WorkflowRunState> {
  const runs: Record<string, WorkflowRunState> = {}
  for (const turn of turns) {
    for (const toolCall of turn.tool_calls) {
      if (!isWorkflowRunToolName(toolCall.tool_name)) continue
      const name = workflowNameFromArguments(toolCall.arguments)
      const prior = previous[toolCall.id]
      if (isFinished(toolCall.status)) {
        // 结构化的 workflow_step 条目是真相源;没有条目(旧记录)才退回工具结果里的 [workflow] 行
        const steps = toolCall.workflow_steps ?? []
        const entries =
          steps.length > 0
            ? workflowEntriesFromSteps(steps)
            : workflowEntriesFromOutput(typeof toolCall.result === "string" ? toolCall.result.trim() : "")
        const status: WorkflowRunState["status"] =
          toolCall.status === "error" && workflowRunCancelled(steps) ? "cancelled" : toolCall.status
        runs[toolCall.id] =
          prior &&
          prior.status === status &&
          prior.name === name &&
          JSON.stringify(prior.entries) === JSON.stringify(entries)
            ? prior
            : { toolCallId: toolCall.id, name, status, entries }
        continue
      }
      runs[toolCall.id] =
        prior && prior.name === name
          ? prior
          : { toolCallId: toolCall.id, name, status: prior?.status ?? "running", entries: prior?.entries ?? [] }
    }
  }
  return runs
}

/** 同一次运行里第 n 个子智能体步骤的描述（历史没有 agent:start 通知时给子回路起标题）。 */
export function workflowAgentStepDescription(
  run: WorkflowRunState | undefined,
  index: number,
): string | null {
  if (!run) return null
  const steps = run.entries.filter(
    (entry): entry is Extract<WorkflowRunEntry, { kind: "step" }> =>
      entry.kind === "step" && entry.stepKind === "agent",
  )
  const desc = steps[index]?.desc.trim()
  return desc ? desc : null
}
