import type { ChatMessage } from "../../schemas/message"
import { parseAskUserQuestion } from "../chat/AskUserQuestionBlock"
import { parsePlanTree } from "./parse-plan-tree"
import type { PlanData, SkillInfo } from "./types"

const PAUSE_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"])

/**
 * Extract structured plan data from planning phase messages.
 *
 * Expects messages between planning_enter/exit markers containing:
 * - search_skills tool calls (Phase 1)
 * - get_skill_content tool calls (Phase 2)
 * - Write tool call to PLAN.yaml with plan YAML (Phase 3)
 */
export function parsePlanMessages(allMessages: ChatMessage[]): PlanData {
  // Extract intent from the first search_skills query
  let intent = ""
  for (const msg of allMessages) {
    if (!msg.tool_calls) continue
    const searchTc = msg.tool_calls.find(
      (tc) => tc.name === "search_skills" || tc.name === "SearchSkills",
    )
    if (searchTc) {
      try {
        intent = JSON.parse(searchTc.arguments).query ?? ""
      } catch {}
      if (intent) break
    }
  }

  const plannerMsgs = allMessages.filter(
    (m) => m.kind !== "planning_enter" && m.kind !== "planning_exit",
  )
  const searchResults: SkillInfo[] = []
  const searchMap = new Map<string, SkillInfo>()
  const selectedSkills: SkillInfo[] = []
  const selectedSet = new Set<string>()
  const askQuestions: PlanData["askQuestions"] = []
  const readFiles: PlanData["readFiles"] = []
  let lastPauseTool: PlanData["lastPauseTool"] = null

  for (const msg of plannerMsgs) {
    if (!msg.tool_calls) continue
    for (const tc of msg.tool_calls) {
      if ((tc.name === "search_skills" || tc.name === "SearchSkills") && tc.result) {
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
      if (
        (tc.name === "get_skill_content" || tc.name === "GetSkillContent") &&
        tc.result
      ) {
        try {
          const data = JSON.parse(tc.result)
          if (!selectedSet.has(data.name)) {
            let existing = searchMap.get(data.name)
            if (!existing) {
              // Skill fetched directly without prior search — auto-add to searchResults
              existing = { name: data.name, description: data.description ?? "" }
              searchMap.set(data.name, existing)
              searchResults.push(existing)
            }
            existing.content = data.content
            existing.references = extractRefs(data.content)
            selectedSkills.push(existing)
            selectedSet.add(data.name)
          }
        } catch {}
      }
      if (tc.name === "AskUserQuestion" && tc.result) {
        const data = parseAskUserQuestion(tc.result)
        if (data) {
          askQuestions.push({ toolCallId: tc.id, data })
        }
      }
      if (tc.name === "Read" && tc.arguments) {
        try {
          const args = JSON.parse(tc.arguments)
          if (typeof args.file_path === "string" && args.file_path) {
            readFiles.push({ path: args.file_path, status: tc.status ?? "done" })
          }
        } catch {}
      }
      // Track the last pause-triggering tool across the whole phase.
      // Multi-round planning produces multiple pauses (e.g. AskUserQuestion
      // then ExitPlanMode); the UI needs the most recent one.
      if (PAUSE_TOOLS.has(tc.name) && tc.status === "done") {
        lastPauseTool = tc.name as PlanData["lastPauseTool"]
      }
    }
  }

  // Find plan content from the last *successful* Write tool call targeting PLAN.yaml
  let planContent = ""
  for (const msg of [...plannerMsgs].reverse()) {
    if (msg.role !== "assistant" || !msg.tool_calls) continue
    for (const tc of msg.tool_calls) {
      if (tc.name === "Write" && tc.arguments && tc.status === "done") {
        // Skip failed writes (result starts with "错误")
        if (typeof tc.result === "string" && tc.result.startsWith("错误")) continue
        try {
          const args = JSON.parse(tc.arguments)
          if (
            typeof args.file_path === "string" &&
            (args.file_path === "PLAN.yaml" || args.file_path.endsWith("/PLAN.yaml")) &&
            args.content
          ) {
            planContent = args.content
            break
          }
        } catch {}
      }
    }
    if (planContent) break
  }

  // Fallback: extract plan content from ExitPlanMode result
  if (!planContent) {
    for (const msg of [...plannerMsgs].reverse()) {
      if (msg.role !== "assistant" || !msg.tool_calls) continue
      for (const tc of msg.tool_calls) {
        if (tc.name === "ExitPlanMode" && tc.result) {
          try {
            const data = JSON.parse(tc.result)
            if (typeof data.plan === "string" && data.plan) {
              planContent = data.plan
              break
            }
          } catch {}
        }
      }
      if (planContent) break
    }
  }

  const plan = parsePlanTree(planContent)

  console.log(
    "[DEBUG:parsePlanMsgs] planContent length:",
    planContent.length,
    "plan:",
    plan != null,
    "searchResults:",
    searchResults.length,
    "selectedSkills:",
    selectedSkills.length,
    "lastPauseTool:",
    lastPauseTool,
  )

  return {
    intent,
    searchResults,
    selectedSkills,
    plan,
    hasPlanContent: planContent.trim().length > 0,
    askQuestions,
    readFiles,
    lastPauseTool,
  }
}

function extractRefs(content: string): string[] {
  const seen = new Set<string>()
  const refs: string[] = []
  for (const m of content.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const ref = m[1].trim()
    if (ref && !seen.has(ref)) {
      seen.add(ref)
      refs.push(ref)
    }
  }
  return refs
}
