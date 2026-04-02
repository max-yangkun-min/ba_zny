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

function toPlanStatus(value: unknown): PlanNode["status"] {
  if (!isNonEmptyString(value)) return "pending"
  const normalized = value.trim().toLowerCase()
  return normalized === "pending" || normalized === "running" || normalized === "done" || normalized === "failed"
    ? normalized
    : "pending"
}

export function parsePlanTree(content: string): { root: PlanNode; notes: string[] } | null {
  if (!content.trim()) return null

  let parsed: unknown
  try {
    parsed = load(content)
  } catch {
    return null
  }

  if (!isPlanDocument(parsed)) return null

  let nodeId = 0
  const createNode = (step: PlanStep, depth: number): PlanNode => {
    const children = Array.isArray(step.children) ? step.children : []
    return {
      id: isNonEmptyString(step.id) ? step.id.trim() : `plan-node-${nodeId++}`,
      label: step.label.trim(),
      skillRef: isNonEmptyString(step.skill) ? step.skill.trim() : null,
      status: toPlanStatus(step.status),
      children: children.map((child) => createNode(child, depth + 1)),
      depth,
    }
  }

  const root: PlanNode = {
    id: "plan-root",
    label: parsed.title.trim(),
    skillRef: null,
    status: "pending",
    children: parsed.steps.map((step) => createNode(step, 1)),
    depth: 0,
  }

  const notes = [parsed.objective.trim(), ...(parsed.notes ?? []).map((note) => note.trim())]

  return { root, notes }
}
