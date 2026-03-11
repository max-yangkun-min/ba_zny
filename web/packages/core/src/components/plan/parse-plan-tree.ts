import type { PlanNode, PlanVariant } from "./types"

/**
 * Parse markdown checklist into a plan tree.
 *
 * Expected format (inside ```markdown code block):
 *   - [ ] [Label] (skill_name)
 *       - [ ] [Sub-task] (无)
 */
export function parsePlanTree(markdown: string): PlanVariant[] {
  // Extract content within ```markdown ... ``` blocks
  const codeBlockMatch = markdown.match(/```(?:markdown)?\s*\n([\s\S]*?)```/)
  const checklistText = codeBlockMatch ? codeBlockMatch[1] : markdown

  const lines = checklistText.split("\n").filter((l) => l.match(/- \[[ x]\]/))
  if (lines.length === 0) return []

  const rootChildren: PlanNode[] = []
  const stack: { node: PlanNode; indent: number }[] = []
  let nodeId = 0

  for (const line of lines) {
    const indentMatch = line.match(/^(\s*)/)
    const indent = indentMatch ? indentMatch[1].length : 0

    const labelMatch = line.match(/\[([^\]]*)\]\s*\(([^)]*)\)/)
    const label = labelMatch ? labelMatch[1] : line.replace(/^[\s\-\[\]x]+/, "").trim()
    const skillRaw = labelMatch ? labelMatch[2].trim() : null
    const skillRef = skillRaw === "无" ? null : skillRaw || null

    const node: PlanNode = {
      id: `plan-node-${nodeId++}`,
      label,
      skillRef,
      children: [],
      depth: 0,
    }

    // Pop stack until we find a parent with less indent
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop()
    }

    if (stack.length > 0) {
      const parent = stack[stack.length - 1].node
      node.depth = parent.depth + 1
      parent.children.push(node)
    } else {
      rootChildren.push(node)
    }

    stack.push({ node, indent })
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
