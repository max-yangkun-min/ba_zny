import { useRenderModeStore } from "../../stores/render-mode-store"
import { visibleSkills } from "./skill-visibility"
import { listSessionSkills, listSessionWorkflows, listSkills, listWorkflows, searchSkills } from "../api/skills"
import type { SkillSearchResult, SkillSummary } from "../schemas/skill"
import type {
  SkillSuggestionItem,
  SkillSuggestionSkillItem,
  SkillWorkflowSuggestionItem,
} from "../components/chat/extensions/skill-mention"

/**
 * `/` 补全菜单的候选来源。首页和会话内共用这一份判定，两处不要各写一份——
 * 首页没有会话，会话内有，差别只体现在这里。
 */
export interface SkillSuggestionOptions {
  /** 会话内传当前会话 id；首页传 null。 */
  sessionId: string | null
}

function toItem(skill: SkillSearchResult | SkillSummary): SkillSuggestionSkillItem {
  return {
    type: "skill",
    skillId: skill.skill_id,
    displayName: skill.display_name,
    description: skill.description,
    local: skill.local,
    // 本地技能天然可用。搜索结果带后端算好的安装状态，列表接口没有这个字段
    // 时按 local 推断。
    installed: "installed" in skill ? skill.installed : skill.local,
  }
}

async function loadSessionSkills(sessionId: string | null) {
  if (!sessionId) return []
  try {
    return visibleSkills(await listSessionSkills(sessionId), useRenderModeStore.getState().renderMode)
  } catch {
    return []
  }
}

/** 空搜索词时最多列出多少个技能。菜单可滚动，这只是防极端情况的上限。 */
const DEFAULT_SUGGESTION_LIMIT = 50

/**
 * 空搜索词时给什么。会话内是「这个会话已经加载的技能」；首页没有会话，
 * 给的是本机全部可用技能，让用户先看见有哪些能选，再继续输入过滤——而不是
 * 像以前那样，因为空查询恒定匹配，把本地技能目录里的头 10 个随机吐出来。
 */
async function getDefaultSuggestions(
  sessionId: string | null,
): Promise<SkillSuggestionSkillItem[]> {
  if (sessionId) {
    return (await loadSessionSkills(sessionId)).map(toItem)
  }
  try {
    return visibleSkills(await listSkills(), useRenderModeStore.getState().renderMode).slice(0, DEFAULT_SUGGESTION_LIMIT).map(toItem)
  } catch {
    return []
  }
}

// 每次新的 / 查询作废上一发在飞请求:Hub 不可达时逐键敲字不能堆一摞
// 各自等满代理超时的孤儿请求(浏览器/服务端/Hub 三层都在白烧)
let workflowsAbort: AbortController | null = null
// 上次成功结果的缓存(按 会话/首页 分键):有缓存时本地技能零等待,
// 刷新在后台走——离线部署里 / 菜单的本地部分不该对网络可见地依赖
const workflowsCache = new Map<string, SkillWorkflowSuggestionItem[]>()

async function loadWorkflows(sessionId: string | null): Promise<SkillWorkflowSuggestionItem[]> {
  workflowsAbort?.abort()
  const ac = new AbortController()
  workflowsAbort = ac
  // 1.5s 预算由本次请求自己的 controller 承担:定时器只 abort 自己这发,
  // 不碰模块全局引用——过期定时器不能反过来掐掉后来者的请求
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, 1500)
  try {
    const res = sessionId
      ? await listSessionWorkflows(sessionId, { signal: ac.signal })
      : await listWorkflows({ signal: ac.signal })
    const items: SkillWorkflowSuggestionItem[] = res.workflows.map((w) => ({
      type: "workflow",
      name: w.name,
      displayName: w.display_name || w.name,
      description: w.description || "",
      inputs: w.inputs ?? [],
    }))
    workflowsCache.set(sessionId ?? "__home__", items)
    return items
  } catch (err) {
    // 被新击键接管的 abort ≠ 失败,不写负缓存(否则菜单拿空列表且不随后台
    // 刷新重渲染,工作流凭空消失);但自己的 1.5s 超时 abort 是真失败——
    // 后端挂起(而非快速拒绝)时必须进负缓存,不然每次击键都白等 1.5s,
    // 还把 Promise.all 里的技能建议一并拖住。
    if (timedOut || (err as Error)?.name !== "AbortError") {
      workflowsCache.set(sessionId ?? "__home__", [])
    }
    return workflowsCache.get(sessionId ?? "__home__") ?? []
  } finally {
    clearTimeout(timer)
    if (workflowsAbort === ac) workflowsAbort = null
  }
}

/** 技能 + 工作流两类候选;工作流排在技能前面(数量少、意图明确)。 */
export async function getSlashSuggestions(
  query: string,
  options: SkillSuggestionOptions,
): Promise<SkillSuggestionItem[]> {
  const q = query.trim().toLowerCase()
  // 有缓存 → 立即用缓存出菜单,刷新在后台走(本地建议不等网络);
  // 无缓存 → 首次才等 loadWorkflows 自持的 1.5s 预算。
  const cached = workflowsCache.get(options.sessionId ?? "__home__")
  let workflowsP: Promise<SkillWorkflowSuggestionItem[]>
  if (cached) {
    void loadWorkflows(options.sessionId)
    workflowsP = Promise.resolve(cached)
  } else {
    workflowsP = loadWorkflows(options.sessionId)
  }
  const [workflows, skills] = await Promise.all([workflowsP, getSkillSuggestions(query, options)])
  const matched = workflows.filter(
    (w) => !q || w.name.toLowerCase().includes(q) || w.displayName.toLowerCase().includes(q) || w.description.toLowerCase().includes(q),
  )
  return [...matched, ...skills]
}

export async function getSkillSuggestions(
  query: string,
  { sessionId }: SkillSuggestionOptions,
): Promise<SkillSuggestionSkillItem[]> {
  const trimmed = query.trim()
  if (!trimmed) {
    return getDefaultSuggestions(sessionId)
  }

  const q = trimmed.toLowerCase()
  const sessionMatches = (await loadSessionSkills(sessionId))
    .filter(
      (skill) =>
        skill.skill_id.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q),
    )
    .map(toItem)

  try {
    const seen = new Set(sessionMatches.map((item) => item.skillId))
    const remote = visibleSkills(await searchSkills(trimmed, 10, undefined, useRenderModeStore.getState().renderMode === "developer"), useRenderModeStore.getState().renderMode)
      .filter((item) => !seen.has(item.skill_id))
      .map(toItem)
    return [...sessionMatches, ...remote]
  } catch {
    return sessionMatches
  }
}
