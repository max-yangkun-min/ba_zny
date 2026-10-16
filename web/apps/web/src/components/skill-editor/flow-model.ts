import yaml from "js-yaml"

export const FLOWS_DIR = "skill_data/flows"

export type FlowStepType = "agent" | "command" | "parallel" | "choice" | "end"

export interface FlowStepView {
  id: string
  type: FlowStepType | string
  description: string
  prompt?: string
  skill?: string
  command?: string
  branches?: FlowStepView[][]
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
  extra?: Record<string, unknown>
  inputs?: string[]
}

const text = (value: unknown): string => (typeof value === "string" ? value : "")

function snippet(value: string, limit = 24): string {
  const flat = value.split(/\s+/).filter(Boolean).join(" ")
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

export function stepLabel(step: FlowStepView): string {
  const own = step.description.trim()
  if (own) return own
  if (step.type === "agent") return snippet(step.prompt ?? "") || step.id
  if (step.type === "command" || step.type === "choice") {
    return snippet(step.command?.trim() ? step.command : (step.prompt ?? "")) || step.id
  }
  return step.id
}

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
    elseStop: step.else_stop === true || (typeof step.else_stop === "string" && /^(yes|on|true)$/i.test(step.else_stop)),
    elseOutput: text(step.else_output) || undefined,
    output: text(step.output) || undefined,
  }
}

const MAX_VIEW_STEPS = 256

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

export function flowNameFromPath(path: string): string | null {
  const match = /(?:^|\/)flows\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/.exec(path)
  return match ? match[1] : null
}

export function flowFromCheck(
  name: string,
  data: { error: string | null; content: string | null } | undefined,
  failed: boolean,
): FlowViewModel | null {
  if (!data) return failed ? { name, steps: [], error: "读不到流程文件" } : null
  if (data.content === null) return { name, steps: [], error: data.error ?? "流程文件不存在" }
  return parseFlowYaml(name, data.content)
}
