import yaml from "js-yaml"

/** 技能编辑会话里流程文件所在目录。 */
export const FLOWS_DIR = "skill_data/flows"

/**
 * skill 目录里 flows/<name>.yaml 的展示模型。只为画图：规则校验在写文件时由后端做
 * （host/resources/flow.py，与发布侧同一套），这里宽松解析，坏的给一句原因。
 */
export type FlowStepType = "agent" | "command" | "parallel" | "choice" | "end"

export interface FlowStepView {
  id: string
  type: FlowStepType | string
  /** YAML 里写的 description（可能为空）；显示用 stepLabel。 */
  description: string
  prompt?: string
  skill?: string
  command?: string
  branches?: FlowStepView[][]
  /** choice 条件成立 / 不成立时的分支（YAML 里的 then / else）。 */
  whenYes?: FlowStepView[]
  whenNo?: FlowStepView[]
  elseStop?: boolean
  elseOutput?: string
  output?: string
}

export interface FlowViewModel {
  name: string
  steps: FlowStepView[]
  error?: string
  /** 顶层除 steps 以外的字段（inputs、result…），写回时原样保留。 */
  extra?: Record<string, unknown>
  /** 输入参数名：与步骤 id 同一命名空间，也能被 {{}} 引用。 */
  inputs?: string[]
}

const text = (value: unknown): string => (typeof value === "string" ? value : "")

function snippet(value: string, limit = 24): string {
  const flat = value.split(/\s+/).filter(Boolean).join(" ")
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/** 显示名：没写 description 时取提示词 / 命令摘要，与后端 _step_desc 同规则。 */
export function stepLabel(step: FlowStepView): string {
  const own = step.description.trim()
  if (own) return own
  if (step.type === "agent") return snippet(step.prompt ?? "") || step.id
  if (step.type === "command" || step.type === "choice") {
    return snippet(step.command?.trim() ? step.command : (step.prompt ?? "")) || step.id
  }
  return step.id
}

/** 省略 id 的步骤按出现顺序补 s1, s2…（跳过显式 id 与输入名），与后端同规则。 */
function fillIds(steps: unknown[], reserved: Set<string>) {
  const walk = function* (list: unknown[], depth: number): Generator<Record<string, unknown>> {
    for (const item of list) {
      if (!item || typeof item !== "object") continue
      const step = item as Record<string, unknown>
      yield step
      if (depth >= 1) continue
      if (Array.isArray(step.branches)) {
        for (const branch of step.branches) if (Array.isArray(branch)) yield* walk(branch, depth + 1)
      }
      for (const key of ["then", "else"]) {
        const sub = step[key]
        if (Array.isArray(sub)) yield* walk(sub, depth + 1)
      }
    }
  }
  const taken = new Set(reserved)
  for (const step of walk(steps, 0)) if (typeof step.id === "string") taken.add(step.id)
  let counter = 0
  for (const step of walk(steps, 0)) {
    if (step.id != null) continue
    let candidate = ""
    do {
      counter += 1
      candidate = `s${counter}`
    } while (taken.has(candidate))
    taken.add(candidate)
    step.id = candidate
  }
}

/**
 * depth：0 = 顶层步骤，1 = 分支里的步骤。分支里不能再嵌套（DSL 规定），更深的一律不展开——
 * 手改文件里 YAML 锚点可以让分支引用自己，不设深度就会无限递归。
 */
function toStep(raw: unknown, depth = 0): FlowStepView {
  const step = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const id = text(step.id) || "?"
  const child = (item: unknown) => toStep(item, depth + 1)
  const list = (value: unknown) => (depth === 0 && Array.isArray(value) ? value.map(child) : undefined)
  return {
    id,
    type: text(step.type),
    description: text(step.description),
    prompt: text(step.prompt) || undefined,
    skill: text(step.skill).trim() || undefined,
    command: text(step.command) || undefined,
    branches:
      depth === 0 && Array.isArray(step.branches)
        ? step.branches.map((branch) => (Array.isArray(branch) ? branch.map(child) : []))
        : undefined,
    whenYes: list(step.then),
    whenNo: list(step.else),
    // 后端 PyYAML 按 YAML 1.1 读：yes / on 也是真
    elseStop: step.else_stop === true || (typeof step.else_stop === "string" && /^(yes|on|true)$/i.test(step.else_stop)),
    elseOutput: text(step.else_output) || undefined,
    output: text(step.output) || undefined,
  }
}

/** 运行时上限 64 步；画图时多给些余量，超了就不展开。 */
const MAX_VIEW_STEPS = 256

/**
 * 展开前先数步骤（数到上限就停）：YAML 锚点能让几行文本在分支里反复引用同一大串步骤，
 * 不数就逐个展开会把页面卡死。
 */
function tooManySteps(steps: unknown[]): boolean {
  let count = 0
  const add = (list: unknown[]) => {
    count += list.length
    return count > MAX_VIEW_STEPS
  }
  if (add(steps)) return true
  for (const item of steps) {
    if (!item || typeof item !== "object") continue
    const step = item as Record<string, unknown>
    const lists = [...(Array.isArray(step.branches) ? step.branches : []), step.then, step.else]
    for (const list of lists) if (Array.isArray(list) && add(list)) return true
  }
  return false
}

const YAML11_TRUE = /^(yes|on|true)$/i
const YAML11_FALSE = /^(no|off|false)$/i

/**
 * 后端 PyYAML 按 YAML 1.1 读 inputs[].required：yes / on 是真。js-yaml 读成字符串，原样写回会带引号，
 * 后端就拒了（required 必须是布尔）——而这里改不了输入。写回前按后端的读法归一。
 */
function withYaml11Booleans(extra: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(extra.inputs)) return extra
  const inputs = extra.inputs.map((item) => {
    if (!item || typeof item !== "object" || typeof (item as Record<string, unknown>).required !== "string") return item
    const required = (item as Record<string, unknown>).required as string
    if (YAML11_TRUE.test(required)) return { ...item, required: true }
    if (YAML11_FALSE.test(required)) return { ...item, required: false }
    return item
  })
  return { ...extra, inputs }
}

export function parseFlowYaml(name: string, source: string): FlowViewModel {
  let data: unknown
  try {
    // json：重复键后者覆盖（与后端 PyYAML 一致），不当成坏文件
    data = yaml.load(source, { json: true })
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error)
    return { name, steps: [], error: `不是合法的 YAML：${reason}` }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { name, steps: [], error: "流程文件顶层必须是对象" }
  }
  const record = data as Record<string, unknown>
  if (!Array.isArray(record.steps) || record.steps.length === 0) {
    return { name, steps: [], error: "流程必须包含非空 steps 数组" }
  }
  const inputs = (Array.isArray(record.inputs) ? record.inputs : []).flatMap((item) =>
    item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string"
      ? [(item as Record<string, unknown>).name as string]
      : [],
  )
  if (tooManySteps(record.steps)) {
    return { name, steps: [], error: `步骤太多（超过 ${MAX_VIEW_STEPS} 个），不画了` }
  }
  fillIds(record.steps, new Set(inputs))
  const { steps, ...extra } = record
  return { name, steps: (steps as unknown[]).map((step) => toStep(step)), extra: withYaml11Booleans(extra), inputs }
}

export function findStep(steps: FlowStepView[], id: string | null | undefined): FlowStepView | null {
  for (const step of steps) {
    if (step.id === id) return step
    for (const list of [...(step.branches ?? []), step.whenYes ?? [], step.whenNo ?? []]) {
      const hit = findStep(list, id)
      if (hit) return hit
    }
  }
  return null
}

/** `flows/<name>.yaml` → name；不是流程文件返回 null。 */
export function flowNameFromPath(path: string): string | null {
  const match = /(?:^|\/)flows\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/.exec(path)
  return match ? match[1] : null
}

/**
 * skill-flow-check 的结果 → 视图。后台刷新失败时 React Query 会同时留着上一次的 data：
 * 有画过的图就接着画，只有从没读到过才显示读不到。
 */
export function flowFromCheck(
  name: string,
  data: { error: string | null; content: string | null } | undefined,
  failed: boolean,
): FlowViewModel | null {
  if (!data) return failed ? { name, steps: [], error: "读不到流程文件" } : null
  if (data.content === null) return { name, steps: [], error: data.error ?? "流程文件不存在" }
  return parseFlowYaml(name, data.content)
}
