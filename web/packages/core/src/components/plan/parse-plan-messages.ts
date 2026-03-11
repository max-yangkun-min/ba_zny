import type { ChatMessage } from "../../schemas/message"
import { parsePlanTree } from "./parse-plan-tree"
import type { PlanData, SkillInfo } from "./types"

/**
 * Extract structured plan data from planner sub-loop messages.
 *
 * Expects messages with loop_name === "planner" containing:
 * - search_skills tool calls (Phase 1)
 * - get_skill_content tool calls (Phase 2)
 * - Final assistant message with plan markdown (Phase 3)
 */
export function parsePlanMessages(allMessages: ChatMessage[]): PlanData {
  // Find the plan tool call's intent
  const rootMsg = allMessages.find(
    (m) => m.loop_name === "root" && m.tool_calls?.some((tc) => tc.name === "plan"),
  )
  let intent = ""
  if (rootMsg) {
    const planTc = rootMsg.tool_calls?.find((tc) => tc.name === "plan")
    if (planTc) {
      try {
        intent = JSON.parse(planTc.arguments).intent ?? ""
      } catch {}
    }
  }

  const plannerMsgs = allMessages.filter((m) => m.loop_name === "planner")
  const searchResults: SkillInfo[] = []
  const searchMap = new Map<string, SkillInfo>()
  const selectedSkills: SkillInfo[] = []
  const selectedSet = new Set<string>()

  for (const msg of plannerMsgs) {
    if (!msg.tool_calls) continue
    for (const tc of msg.tool_calls) {
      if (tc.name === "search_skills" && tc.result) {
        try {
          const results: { name: string; description: string }[] = JSON.parse(tc.result)
          for (const r of results) {
            if (!searchMap.has(r.name)) {
              const skill: SkillInfo = { name: r.name, description: r.description }
              searchMap.set(r.name, skill)
              searchResults.push(skill)
            }
          }
        } catch {}
      }
      if (tc.name === "get_skill_content" && tc.result) {
        try {
          const data = JSON.parse(tc.result)
          const existing = searchMap.get(data.name)
          if (existing && !selectedSet.has(data.name)) {
            existing.content = data.content
            existing.references = extractRefs(data.content)
            selectedSkills.push(existing)
            selectedSet.add(data.name)
          }
        } catch {}
      }
    }
  }

  // Find the final planner message with plan checklist (detect by markdown code block or checklist pattern)
  const hasPlanContent = (c: string) => /```(?:markdown)?/.test(c) || /- \[[ x]\]/.test(c)
  const lastPlannerMsg = [...plannerMsgs]
    .reverse()
    .find(
      (m) => m.role === "assistant" && typeof m.content === "string" && hasPlanContent(m.content),
    )

  const planContent = typeof lastPlannerMsg?.content === "string" ? lastPlannerMsg.content : ""
  const variants = parsePlanTree(planContent)

  return { intent, searchResults, selectedSkills, variants }
}

function extractRefs(content: string): string[] {
  const refs: string[] = []
  for (const m of content.matchAll(/\[\[([^\]]+)\]\]/g)) {
    refs.push(m[1].trim())
  }
  return refs
}
