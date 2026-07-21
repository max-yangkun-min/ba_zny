import { load } from "js-yaml"
import type { PlanNode } from "./types"

interface PlanStep {
  label: string
  skill?: string
  id?: string
  status?: string
  children?: PlanStep[]
}

interface PlanDocument {
  title: string
  objective: string
  steps: PlanStep[]
  notes?: string[]
}

interface ParsedPlanResult {
  plan: { root: PlanNode; notes: string[] } | null
  error: string | null
}

export type PlanStatusMap = Record<string, PlanNode["status"]>

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPlanStep(value: unknown): value is PlanStep {
  if (!value || typeof value !== "object") return false
  const step = value as Record<string, unknown>
  if (!isNonEmptyString(step.label)) return false
  if ("skill" in step && step.skill !== undefined && !isNonEmptyString(step.skill)) return false
  if ("children" in step && !Array.isArray(step.children)) return false

  const children = Array.isArray(step.children) ? step.children : []
  if (children.length > 0 && !isNonEmptyString(step.skill)) return false
  return children.every((child) => isPlanStep(child))
}

function isPlanDocument(value: unknown): value is PlanDocument {
  if (!value || typeof value !== "object") return false
  const doc = value as Record<string, unknown>
  if (!isNonEmptyString(doc.title) || !isNonEmptyString(doc.objective)) return false
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) return false
  if (!doc.steps.every((step) => isPlanStep(step))) return false
  if ("notes" in doc) {
    if (!Array.isArray(doc.notes)) return false
    if (!doc.notes.every((note) => isNonEmptyString(note))) return false
  }
  return true
}

function getPlanDocumentError(value: unknown): string {
  if (!value || typeof value !== "object") return "PLAN.yaml 顶层结构必须是对象"

  const doc = value as Record<string, unknown>
  if (!isNonEmptyString(doc.title)) return "PLAN.yaml 缺少非空 title"
  if (!isNonEmptyString(doc.objective)) return "PLAN.yaml 缺少非空 objective"
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) return "PLAN.yaml 缺少非空 steps"
  if (!doc.steps.every((step) => isPlanStep(step))) {
    return "PLAN.yaml 步骤结构无效，请检查 label / skill / children"
  }
  if ("notes" in doc) {
    if (!Array.isArray(doc.notes) || !doc.notes.every((note) => isNonEmptyString(note))) {
      return "PLAN.yaml notes 必须是非空字符串列表"
    }
  }
  return "PLAN.yaml 结构无效"
}

function toPlanStatus(value: unknown): PlanNode["status"] {
  if (!isNonEmptyString(value)) return "pending"
  const normalized = value.trim().toLowerCase()
  return normalized === "pending" || normalized === "running" || normalized === "done" || normalized === "failed"
    ? normalized
    : "pending"
}

export function parsePlanTree(content: string): { root: PlanNode; notes: string[] } | null {
  return parsePlanTreeResult(content).plan
}

export function applyPlanStatusesById(root: PlanNode, statuses: PlanStatusMap): PlanNode {
  const nextStatus = statuses[root.id] ?? root.status
  const children = Array.isArray(root.children) ? root.children : []
  return {
    ...root,
    status: nextStatus,
    children: children.map((child) => applyPlanStatusesById(child, statuses)),
  }
}

export function parsePlanTreeResult(content: string): ParsedPlanResult {
  if (!content.trim()) {
    return { plan: null, error: null }
  }

  let parsed: unknown
  try {
    parsed = load(content)
  } catch (error) {
    return {
      plan: null,
      error: error instanceof Error ? `PLAN.yaml YAML 语法错误：${error.message}` : "PLAN.yaml YAML 语法错误",
    }
  }

  if (!isPlanDocument(parsed)) {
    return { plan: null, error: getPlanDocumentError(parsed) }
  }

  const createNode = (step: PlanStep, depth: number, fallbackId: string): PlanNode => {
    const children = Array.isArray(step.children) ? step.children : []
    return {
      id: isNonEmptyString(step.id) ? step.id.trim() : fallbackId,
      label: step.label.trim(),
      skillRef: isNonEmptyString(step.skill) ? step.skill.trim() : null,
      status: toPlanStatus(step.status),
      children: children.map((child, index) => createNode(child, depth + 1, `${fallbackId}.${index + 1}`)),
      depth,
    }
  }

  const root: PlanNode = {
    id: "plan-root",
    label: parsed.title.trim(),
    skillRef: null,
    status: "pending",
    children: parsed.steps.map((step, index) => createNode(step, 1, `${index + 1}`)),
    depth: 0,
  }

  const notes = [parsed.objective.trim(), ...(parsed.notes ?? []).map((note) => note.trim())]

  return { plan: { root, notes }, error: null }
}
