import type { ChatMessage } from "../../schemas/message"
import { parseAskUserQuestion } from "../chat/AskUserQuestionBlock"
import { applyPlanStatusesById, parsePlanTreeResult, type PlanStatusMap } from "./parse-plan-tree"
import type { PlanData, SkillInfo } from "./types"

function resultAsString(result: unknown): string | null {
  if (typeof result === "string") return result
  return null
}

const PAUSE_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"])
const READ_FILE_TOOLS = new Set(["Read"])
const PLAN_WRITE_TOOLS = new Set(["Write"])
const PLAN_EDIT_TOOLS = new Set(["Edit"])

function isPlanYamlPath(value: unknown): value is string {
  return typeof value === "string" && (value === "PLAN.yaml" || value.endsWith("/PLAN.yaml"))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function applyReplaceEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string | null {
  if (!oldText) {
    return null
  }
  if (content.includes(oldText)) {
    return replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, newText)
  }

  const pattern = oldText
    .split(/(\s+)/u)
    .filter((part) => part.length > 0)
    .map((part) => (/\s+/u.test(part) ? "\\s+" : escapeRegExp(part)))
    .join("")
  if (!pattern) {
    return null
  }
  const matches = [...content.matchAll(new RegExp(pattern, "gu"))]
  if (matches.length !== 1) {
    return null
  }
  const match = matches[0]
  const start = match.index
  const end = start + match[0].length
  return `${content.slice(0, start)}${newText}${content.slice(end)}`
}

function getSkillId(payload: { skill_id?: string; name?: string } | null | undefined): string {
  if (!payload) {
    return ""
  }
  if (typeof payload.skill_id === "string" && payload.skill_id) {
    return payload.skill_id
  }
  if (typeof payload.name === "string" && payload.name) {
    return payload.name
  }
  return ""
}

function getSkillDisplayName(
  payload: { display_name?: string; skill_id?: string; name?: string } | null | undefined,
): string | undefined {
  if (!payload || typeof payload.display_name !== "string") {
    return undefined
  }
  const displayName = payload.display_name.trim()
  if (!displayName) {
    return undefined
  }
  const skillId = getSkillId(payload)
  return displayName === skillId ? undefined : displayName
}

function parseModeChange(message: ChatMessage): { from: string; to: string } | null {
  if (message.kind !== "mode_change" || typeof message.content !== "string") {
    return null
  }
  try {
    const parsed = JSON.parse(message.content) as { from?: unknown; to?: unknown }
    if (typeof parsed.from === "string" && typeof parsed.to === "string") {
      return { from: parsed.from, to: parsed.to }
    }
  } catch {}
  return null
}

function isPlanningBoundaryMessage(message: ChatMessage): boolean {
  if (message.kind === "planning_enter" || message.kind === "planning_exit") {
    return true
  }
  const modeChange = parseModeChange(message)
  if (!modeChange) {
    return false
  }
  return modeChange.to === "planning" || modeChange.from === "planning"
}

/**
 * Extract structured plan data from planning phase messages.
 *
 * Expects messages between planning_enter/exit markers containing:
 * - search_skills tool calls (Phase 1)
 * - get_skill_content tool calls (Phase 2)
 * - Write tool call to PLAN.yaml with plan YAML (Phase 3)
 */
export function parsePlanMessages(allMessages: ChatMessage[]): PlanData {
  const messages = Array.isArray(allMessages) ? allMessages : []
  // Extract intent from the first search_skills query
  let intent = ""
  for (const msg of messages) {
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

  const plannerMsgs = messages.filter(
    (message) => !isPlanningBoundaryMessage(message),
  )
  const searchResults: SkillInfo[] = []
  const searchMap = new Map<string, SkillInfo>()
  const selectedSkills: SkillInfo[] = []
  const selectedSet = new Set<string>()
  const askQuestions: PlanData["askQuestions"] = []
  const readFiles: PlanData["readFiles"] = []
  let lastPauseTool: PlanData["lastPauseTool"] = null
  let planContent = ""
  let planContentPriority = 0
  let latestStatuses: PlanStatusMap = {}

  const setPlanContent = (nextContent: unknown, priority: number) => {
    if (typeof nextContent !== "string" || !nextContent.trim()) {
      return
    }
    if (priority < planContentPriority) {
      return
    }
    planContent = nextContent
    planContentPriority = priority
  }

  const applyPlanEdit = (args: Record<string, unknown>) => {
    if (Array.isArray(args.edits)) {
      for (const rawEdit of args.edits) {
        if (!rawEdit || typeof rawEdit !== "object" || Array.isArray(rawEdit)) {
          continue
        }
        const edit = rawEdit as Record<string, unknown>
        const oldText = typeof edit.old_text === "string" ? edit.old_text : ""
        const newText = typeof edit.new_text === "string" ? edit.new_text : ""
        if (!planContent) {
          continue
        }
        planContent = applyReplaceEdit(planContent, oldText, newText, edit.all === true) ?? planContent
      }
      return
    }

    const oldString = typeof args.old_string === "string" ? args.old_string : ""
    const newString = typeof args.new_string === "string" ? args.new_string : ""
    if (!planContent || !oldString || !planContent.includes(oldString)) {
      return
    }
    planContent = planContent.replace(oldString, newString)
  }

  const maybeParsePlanStatus = (msg: ChatMessage) => {
    if (msg.kind !== "plan_status") return
    if (typeof msg.content !== "string" || !msg.content.trim()) return
    try {
      const data = JSON.parse(msg.content) as { plan_yaml?: unknown; statuses?: unknown }
      setPlanContent(data.plan_yaml, 3)
      if (data.statuses && typeof data.statuses === "object" && !Array.isArray(data.statuses)) {
        latestStatuses = Object.fromEntries(
          Object.entries(data.statuses)
            .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string")
            .map(([stepId, status]) => [stepId, normalizePlanStatus(status)]),
        )
      }
    } catch {}
  }

  for (const msg of plannerMsgs) {
    maybeParsePlanStatus(msg)
    if (!msg.tool_calls) continue
    for (const tc of msg.tool_calls) {
      if ((tc.name === "search_skills" || tc.name === "SearchSkills") && resultAsString(tc.result)) {
        try {
          const parsed = JSON.parse(resultAsString(tc.result)!)
          const results: Array<{
            skill_id?: string
            name?: string
            display_name?: string
            description?: string
          }> =
            Array.isArray(parsed) ? parsed : Array.isArray(parsed?.results) ? parsed.results : []
          for (const r of results) {
            const skillId = getSkillId(r)
            if (!skillId || searchMap.has(skillId)) continue
            const skill: SkillInfo = {
              skillId,
              displayName: getSkillDisplayName(r),
              description: r.description ?? "",
            }
            searchMap.set(skillId, skill)
            searchResults.push(skill)
          }
        } catch {}
      }
      if (
        (tc.name === "get_skill_content" || tc.name === "GetSkillContent") &&
        resultAsString(tc.result)
      ) {
        try {
          const data = JSON.parse(resultAsString(tc.result)!) as {
            skill_id?: string
            name?: string
            display_name?: string
            description?: string
            content?: string
          }
          const skillId = getSkillId(data)
          if (!skillId || selectedSet.has(skillId)) continue
          let existing = searchMap.get(skillId)
          if (!existing) {
            // Skill fetched directly without prior search — auto-add to searchResults
            existing = {
              skillId,
              displayName: getSkillDisplayName(data),
              description: data.description ?? "",
            }
            searchMap.set(skillId, existing)
            searchResults.push(existing)
          }
          existing.displayName ??= getSkillDisplayName(data)
          existing.content = data.content
          existing.references = extractRefs(data.content ?? "")
          selectedSkills.push(existing)
          selectedSet.add(skillId)
        } catch {}
      }
      if (tc.name === "AskUserQuestion" && resultAsString(tc.result)) {
        const data = parseAskUserQuestion(resultAsString(tc.result))
        if (data) {
          askQuestions.push({ toolCallId: tc.id, data })
        }
      }
      if (READ_FILE_TOOLS.has(tc.name) && tc.arguments) {
        try {
          const args = JSON.parse(tc.arguments)
          if (typeof args.file_path === "string" && args.file_path) {
            readFiles.push({ path: args.file_path, status: tc.status ?? "done" })
          }
        } catch {}
      }
      if (
        PLAN_WRITE_TOOLS.has(tc.name) &&
        tc.arguments &&
        tc.status === "done" &&
        !(typeof tc.result === "string" && tc.result.startsWith("错误"))
      ) {
        try {
          const args = JSON.parse(tc.arguments) as {
            file_path?: unknown
            content?: unknown
          }
          if (isPlanYamlPath(args.file_path) && typeof args.content === "string") {
            setPlanContent(args.content, 1)
          }
        } catch {}
      }
      if (
        PLAN_EDIT_TOOLS.has(tc.name) &&
        tc.arguments &&
        tc.status === "done" &&
        !(typeof tc.result === "string" && tc.result.startsWith("错误"))
      ) {
        try {
          const args = JSON.parse(tc.arguments) as {
            file_path?: unknown
            path?: unknown
            old_string?: unknown
            new_string?: unknown
          }
          if (isPlanYamlPath(args.path) || isPlanYamlPath(args.file_path)) {
            applyPlanEdit(args as Record<string, unknown>)
          }
        } catch {}
      }
      // Track the last pause-triggering tool across the whole phase.
      // Multi-round planning produces multiple pauses (e.g. AskUserQuestion
      // then ExitPlanMode); the UI needs the most recent one.
      if (PAUSE_TOOLS.has(tc.name) && tc.status === "done") {
        lastPauseTool = tc.name as PlanData["lastPauseTool"]
      }
      if (tc.name === "ExitPlanMode" && resultAsString(tc.result)) {
        try {
          const data = JSON.parse(resultAsString(tc.result)!) as { plan?: unknown }
          setPlanContent(data.plan, 2)
        } catch {}
      }
    }
  }

  const { plan: parsedPlan, error: parseError } = parsePlanTreeResult(planContent)
  const plan =
    parsedPlan == null
      ? null
      : {
          ...parsedPlan,
          root: applyPlanStatusesById(parsedPlan.root, latestStatuses),
        }

  return {
    intent,
    searchResults,
    selectedSkills,
    plan,
    hasPlanContent: planContent.trim().length > 0,
    parseError,
    askQuestions,
    readFiles,
    lastPauseTool,
  }
}

function normalizePlanStatus(value: string): "pending" | "running" | "done" | "failed" {
  const normalized = value.trim().toLowerCase()
  return normalized === "running" || normalized === "done" || normalized === "failed"
    ? normalized
    : "pending"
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
