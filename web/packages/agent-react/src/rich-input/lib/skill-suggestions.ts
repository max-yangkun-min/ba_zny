import type { BladeClient } from "@blade-hq/agent-client"
import type { ChatRenderMode } from "../../chat/runtime/environment"
import type { SkillSuggestionItem, SkillSuggestionSkillItem } from "../extensions/skill-mention"
import { visibleSkills } from "../../chat/lib/skill-visibility"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"

interface SkillSummary {
  skill_id: string
  display_name: string
  description: string
  builtin?: boolean
  local: boolean
  /** 主体是固定流程(flows/main.yaml)。旧后端不返回时为 undefined。 */
  has_flow?: boolean
}

/** 该账号在 Hub 已安装的技能（`/api/skills/installed`，透传 Hub 列表）。 */
interface InstalledSkill {
  id: string
  display_name?: string | null
  description?: string | null
  has_flow?: boolean
}

interface SkillSearchResult extends SkillSummary {
  /** 本地技能恒为 true；Hub 结果为该账号是否已安装。 */
  installed: boolean
}

const sessionPath = (sessionId: string, rest: string) => `/api/sessions/${encodeURIComponent(sessionId)}/${rest}`

/**
 * `/` 补全菜单的候选来源。首页和会话内共用这一份判定，两处不要各写一份——
 * 首页没有会话，会话内有，差别只体现在这里。
 */
export interface SkillSuggestionOptions {
  client: BladeClient
  /** 会话内传当前会话 id；首页传 null。 */
  sessionId: string | null
  /** 开发者视图显示平台内置技能，其余视图隐藏。 */
  renderMode: ChatRenderMode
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
    hasFlow: skill.has_flow === true,
  }
}

/**
 * `/` 菜单每敲一个字都会重新问一次候选。会话技能、本机技能列表、同一个搜索词的结果
 * 在一轮连续输入里不会变，按键缓存一小段时间：缓存的是 Promise，并发的几次按键也
 * 合并成一次请求。失败不留缓存。缓存的是未按显示模式过滤的原始列表，切换模式立即生效。
 */
const CACHE_TTL_MS = 15_000

/**
 * 缓存与在途状态按 client 分开（不同后端、不同 BladeProvider 互不串），换身份时经
 * `resetInputCaches` 清空。
 */
interface SuggestionCaches {
  requests: Map<string, { at: number; request: Promise<unknown> }>
  searchSeq: number
}

const cachesByClient = new WeakMap<BladeClient, SuggestionCaches>()

function cachesFor(client: BladeClient): SuggestionCaches {
  const existing = cachesByClient.get(client)
  if (existing) return existing
  const caches: SuggestionCaches = { requests: new Map(), searchSeq: 0 }
  cachesByClient.set(client, caches)
  onInputCachesReset(client, () => {
    if (cachesByClient.get(client) === caches) cachesByClient.delete(client)
  })
  return caches
}

function cached<T>(client: BladeClient, key: string, load: () => Promise<T>): Promise<T> {
  const { requests } = cachesFor(client)
  const hit = requests.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.request as Promise<T>
  const request = load()
  request.catch(() => {
    if (requests.get(key)?.request === request) requests.delete(key)
  })
  requests.set(key, { at: Date.now(), request })
  return request
}

/** 会话的技能变了（连接器开关插件等）：下一次 `/` 菜单重新取。 */
export function invalidateSlashSuggestions(client: BladeClient, sessionId: string | null): void {
  cachesFor(client).requests.delete(`session-skills:${sessionId ?? ""}`)
}

async function loadSessionSkills({ client, sessionId, renderMode }: SkillSuggestionOptions) {
  if (!sessionId) return []
  try {
    const skills = await cached(client, `session-skills:${sessionId}`, () =>
      client.json<SkillSummary[]>("GET", sessionPath(sessionId, "skills")),
    )
    return visibleSkills(skills, renderMode)
  } catch {
    return []
  }
}

/** 首页空词补全最多等 Hub 已装列表多久（毫秒）。 */
const HUB_WAIT_MS = 600

/** 空搜索词时最多列出多少个技能。菜单可滚动，这只是防极端情况的上限。 */
const DEFAULT_SUGGESTION_LIMIT = 50

/**
 * 空搜索词时给什么。会话内是「这个会话已经加载的技能」；首页没有会话，
 * 给的是本机可用技能加上这个账号在 Hub 装过的技能（固定流程技能多半从 Hub 装来，
 * 以前靠单独的「工作流」一组露出），让用户先看见有哪些能选，再继续输入过滤。
 */
async function getDefaultSuggestions(options: SkillSuggestionOptions): Promise<SkillSuggestionSkillItem[]> {
  if (options.sessionId) {
    return (await loadSessionSkills(options)).map(toItem)
  }
  const { client, renderMode } = options
  // Hub 不通时失败也缓存成空列表（TTL 内不反复等）；本地技能不等 Hub，最多等一小会儿，
  // 没回来就先给本地，请求在缓存里继续，下次打开菜单就有
  const installedRequest = cached(client, "installed-skills", () =>
    client.json<InstalledSkill[]>("GET", "/api/skills/installed").catch(() => [] as InstalledSkill[]),
  )
  try {
    const local = await cached(client, "skills", () => client.json<SkillSummary[]>("GET", "/api/skills"))
    const installed = await Promise.race([
      installedRequest,
      new Promise<InstalledSkill[]>((resolve) => setTimeout(() => resolve([]), HUB_WAIT_MS)),
    ])
    const seen = new Set(local.map((skill) => skill.skill_id))
    const hub: SkillSearchResult[] = (Array.isArray(installed) ? installed : [])
      .filter((skill) => skill.id && !seen.has(skill.id))
      .map((skill) => ({
        skill_id: skill.id,
        display_name: skill.display_name ?? "",
        description: skill.description ?? "",
        local: false,
        installed: true,
        has_flow: skill.has_flow,
      }))
    // 各自封顶再拼：本地技能多也不能把 Hub 装的（常是固定流程）挤出菜单
    return [
      ...visibleSkills(local, renderMode).slice(0, DEFAULT_SUGGESTION_LIMIT),
      ...visibleSkills(hub, renderMode).slice(0, DEFAULT_SUGGESTION_LIMIT),
    ].map(toItem)
  } catch {
    return []
  }
}

/** `/` 菜单的全部候选:只有技能——固定流程也是技能(带 hasFlow),没有单独的一组。 */
export async function getSlashSuggestions(
  query: string,
  options: SkillSuggestionOptions,
): Promise<SkillSuggestionItem[]> {
  return getSkillSuggestions(query, options)
}

/** 搜索词停顿多久才问服务端。 */
const SEARCH_DEBOUNCE_MS = 150

export async function getSkillSuggestions(
  query: string,
  options: SkillSuggestionOptions,
): Promise<SkillSuggestionSkillItem[]> {
  const trimmed = query.trim()
  if (!trimmed) {
    return getDefaultSuggestions(options)
  }

  // 连续输入时只让最后一个搜索词去问服务端；被后续按键取代的这次只给本会话的匹配
  const caches = cachesFor(options.client)
  const seq = ++caches.searchSeq
  const q = trimmed.toLowerCase()
  const sessionMatches = (await loadSessionSkills(options))
    .filter(
      (skill) =>
        skill.skill_id.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q),
    )
    .map(toItem)

  await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS))
  if (seq !== caches.searchSeq) return sessionMatches

  try {
    const seen = new Set(sessionMatches.map((item) => item.skillId))
    const { client, renderMode } = options
    const includeBuiltin = renderMode === "developer"
    const results = await cached(client, `search:${includeBuiltin}:${trimmed}`, () => {
      const params = new URLSearchParams({ q: trimmed, limit: "10", include_builtin: String(includeBuiltin) })
      return client
        .json<{ results: SkillSearchResult[] }>("GET", `/api/skills/search?${params}`)
        .then((response) => response.results)
    })
    const remote = visibleSkills(results, renderMode)
      .filter((item) => !seen.has(item.skill_id))
      .map(toItem)
    return [...sessionMatches, ...remote]
  } catch {
    return sessionMatches
  }
}
