import type { PlanNode, PlanVariant } from "./types"

const NUMBERED_LINE_RE = /^(\d+(?:\.\d+)*)\.\s+(.+)$/
const FENCED_BLOCK_RE = /```(?:markdown)?\s*\n([\s\S]*?)```/gi

/** Return only the first contiguous block of numbered lines from text. */
function firstNumberedSegment(text: string): string[] {
  const lines: string[] = []
  let started = false

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    if (NUMBERED_LINE_RE.test(line)) {
      lines.push(line)
      started = true
      continue
    }
    if (started) break
  }

  return lines
}

function extractPlanLines(markdown: string): string[] {
  for (const match of markdown.matchAll(FENCED_BLOCK_RE)) {
    const lines = firstNumberedSegment(match[1])
    if (lines.length > 0) return lines
  }

  return firstNumberedSegment(markdown)
}

/**
 * Parse numbered plan list into a plan tree.
 *
 * Expected format (inside ```markdown code block or raw):
 *   1. IT环境开通 [[IT环境开通]]
 *   1.1. 账号开通 [[账号开通]]
 *   1.1.1. 收集员工信息
 *   1.1.2. 创建统一认证账号
 *   2. 验证环境
 */
export function parsePlanTree(markdown: string): PlanVariant[] {
  const lines = extractPlanLines(markdown)
  if (lines.length === 0) return []

  const rootChildren: PlanNode[] = []
  // Map number prefix -> PlanNode for parent lookup
  const prefixToNode = new Map<string, PlanNode>()
  let nodeId = 0

  for (const line of lines) {
    const m = line.match(NUMBERED_LINE_RE)
    if (!m) continue

    const numberPrefix = m[1] // e.g. "1.1.2"
    const content = m[2].trim()

    // Extract skill reference [[SkillName]]
    const skillMatch = content.match(/\[\[([^\]]+)\]\]/)
    const skillRef = skillMatch ? skillMatch[1].trim() : null
    const label = content.replace(/\s*\[\[[^\]]+\]\]\s*/g, "").trim()

    const depth = numberPrefix.split(".").length - 1 // "1" -> 0, "1.1" -> 1

    const node: PlanNode = {
      id: `plan-node-${nodeId++}`,
      label,
      skillRef,
      children: [],
      depth,
    }

    prefixToNode.set(numberPrefix, node)

    // Find parent by removing last segment (e.g. "1.1.2" -> "1.1")
    const lastDot = numberPrefix.lastIndexOf(".")
    if (lastDot !== -1) {
      const parentPrefix = numberPrefix.substring(0, lastDot)
      const parent = prefixToNode.get(parentPrefix)
      if (parent) {
        parent.children.push(node)
      } else {
        rootChildren.push(node)
      }
    } else {
      rootChildren.push(node)
    }
  }

  // Extract notes from the "说明" section
  const notes: string[] = []
  const notesSection = markdown.match(/###\s*说明\s*\n([\s\S]*?)(?:\n---|\n##|$)/)
  if (notesSection) {
    const noteLines = notesSection[1]
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("-") || /^\d+\./.test(l))
    for (const nl of noteLines) {
      notes.push(nl.replace(/^[-\d.]+\s*/, "").replace(/\*\*/g, ""))
    }
  }

  // Wrap in a single root if there are multiple top-level nodes
  const root: PlanNode =
    rootChildren.length === 1
      ? rootChildren[0]
      : {
          id: "plan-root",
          label: "执行计划",
          skillRef: null,
          children: rootChildren,
          depth: 0,
        }

  // When a synthetic root was added, bump all descendant depths by 1
  if (rootChildren.length > 1) {
    const bumpDepth = (node: PlanNode) => {
      node.depth += 1
      for (const child of node.children) bumpDepth(child)
    }
    for (const child of rootChildren) bumpDepth(child)
  }

  return [{ name: "标准方案", root, notes }]
}
