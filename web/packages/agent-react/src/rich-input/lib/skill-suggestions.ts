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
  has_flow?: boolean
}

interface InstalledSkill {
  id: string
  display_name?: string | null
  description?: string | null
  has_flow?: boolean
}

interface SkillSearchResult extends SkillSummary {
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
    installed: "installed" in skill ? skill.installed : skill.local,
    hasFlow: skill.has_flow === true,
  }
}

const CACHE_TTL_MS = 15_000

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

const HUB_WAIT_MS = 600

const DEFAULT_SUGGESTION_LIMIT = 50

async function getDefaultSuggestions(options: SkillSuggestionOptions): Promise<SkillSuggestionSkillItem[]> {
  if (options.sessionId) {
    return (await loadSessionSkills(options)).map(toItem)
  }
  const { client, renderMode } = options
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

const SEARCH_DEBOUNCE_MS = 150

export async function getSkillSuggestions(
  query: string,
  options: SkillSuggestionOptions,
): Promise<SkillSuggestionSkillItem[]> {
  const trimmed = query.trim()
  if (!trimmed) {
    return getDefaultSuggestions(options)
  }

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
