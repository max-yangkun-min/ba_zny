import type { BladeClient } from "@blade-hq/agent-client"
import type { ChatRenderMode } from "../../chat/runtime/environment"
import type {
  SkillSuggestionItem,
  SkillSuggestionSkillItem,
  SkillWorkflowSuggestionItem,
  WorkflowInputSummary,
} from "../extensions/skill-mention"
import { visibleSkills } from "../../chat/lib/skill-visibility"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"

interface SkillSummary {
  skill_id: string
  display_name: string
  description: string
  builtin?: boolean
  local: boolean
}

interface SkillSearchResult extends SkillSummary {
  /** 本地技能恒为 true；Hub 结果为该账号是否已安装。 */
  installed: boolean
}

interface WorkflowSummary {
  name: string
  display_name?: string | null
  description?: string | null
  inputs?: WorkflowInputSummary[]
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
  // 上次成功的工作流结果(按 会话/首页 分键):有缓存时本地技能零等待,
  // 刷新在后台走——离线部署里 / 菜单的本地部分不该对网络可见地依赖
  workflows: Map<string, SkillWorkflowSuggestionItem[]>
  // 上次刷新工作流的时间：有缓存且还新鲜时，逐键输入不再触发后台刷新
  workflowsRefreshedAt: Map<string, number>
  // 新的 / 查询作废上一发在飞的工作流请求:Hub 不可达时逐键敲字不能堆一摞
  // 各自等满代理超时的孤儿请求(浏览器/服务端/Hub 三层都在白烧)
  workflowsAbort: AbortController | null
  searchSeq: number
}

const cachesByClient = new WeakMap<BladeClient, SuggestionCaches>()

function cachesFor(client: BladeClient): SuggestionCaches {
  const existing = cachesByClient.get(client)
  if (existing) return existing
  const caches: SuggestionCaches = {
    requests: new Map(),
    workflows: new Map(),
    workflowsRefreshedAt: new Map(),
    workflowsAbort: null,
    searchSeq: 0,
  }
  cachesByClient.set(client, caches)
  onInputCachesReset(client, () => {
    caches.workflowsAbort?.abort()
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
  const caches = cachesFor(client)
  caches.requests.delete(`session-skills:${sessionId ?? ""}`)
  caches.workflows.delete(sessionId ?? "__home__")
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

/** 空搜索词时最多列出多少个技能。菜单可滚动，这只是防极端情况的上限。 */
const DEFAULT_SUGGESTION_LIMIT = 50

/**
 * 空搜索词时给什么。会话内是「这个会话已经加载的技能」；首页没有会话，
 * 给的是本机全部可用技能，让用户先看见有哪些能选，再继续输入过滤——而不是
 * 像以前那样，因为空查询恒定匹配，把本地技能目录里的头 10 个随机吐出来。
 */
async function getDefaultSuggestions(options: SkillSuggestionOptions): Promise<SkillSuggestionSkillItem[]> {
  if (options.sessionId) {
    return (await loadSessionSkills(options)).map(toItem)
  }
  try {
    const skills = await cached(options.client, "skills", () => options.client.json<SkillSummary[]>("GET", "/api/skills"))
    return visibleSkills(skills, options.renderMode)
      .slice(0, DEFAULT_SUGGESTION_LIMIT)
      .map(toItem)
  } catch {
    return []
  }
}

async function loadWorkflows(client: BladeClient, sessionId: string | null): Promise<SkillWorkflowSuggestionItem[]> {
  const caches = cachesFor(client)
  caches.workflowsAbort?.abort()
  const ac = new AbortController()
  caches.workflowsAbort = ac
  // 1.5s 预算由本次请求自己的 controller 承担:定时器只 abort 自己这发,
  // 不碰模块全局引用——过期定时器不能反过来掐掉后来者的请求
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, 1500)
  try {
    const res = await client.jsonFromInit<{ workflows: WorkflowSummary[] }>(
      sessionId ? sessionPath(sessionId, "workflows") : "/api/workflows",
      { signal: ac.signal },
    )
    const items: SkillWorkflowSuggestionItem[] = res.workflows.map((w) => ({
      type: "workflow",
      name: w.name,
      displayName: w.display_name || w.name,
      description: w.description || "",
      inputs: w.inputs ?? [],
    }))
    caches.workflows.set(sessionId ?? "__home__", items)
    caches.workflowsRefreshedAt.set(sessionId ?? "__home__", Date.now())
    return items
  } catch (err) {
    // 被新击键接管的 abort ≠ 失败,不写负缓存(否则菜单拿空列表且不随后台
    // 刷新重渲染,工作流凭空消失);但自己的 1.5s 超时 abort 是真失败——
    // 后端挂起(而非快速拒绝)时必须进负缓存,不然每次击键都白等 1.5s,
    // 还把 Promise.all 里的技能建议一并拖住。
    if (timedOut || (err as Error)?.name !== "AbortError") {
      caches.workflows.set(sessionId ?? "__home__", [])
    }
    return caches.workflows.get(sessionId ?? "__home__") ?? []
  } finally {
    clearTimeout(timer)
    if (caches.workflowsAbort === ac) caches.workflowsAbort = null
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
  const cacheKey = options.sessionId ?? "__home__"
  const caches = cachesFor(options.client)
  const cachedWorkflows = caches.workflows.get(cacheKey)
  let workflowsP: Promise<SkillWorkflowSuggestionItem[]>
  if (cachedWorkflows) {
    if (Date.now() - (caches.workflowsRefreshedAt.get(cacheKey) ?? 0) >= CACHE_TTL_MS) {
      void loadWorkflows(options.client, options.sessionId)
    }
    workflowsP = Promise.resolve(cachedWorkflows)
  } else {
    workflowsP = loadWorkflows(options.client, options.sessionId)
  }
  const [workflows, skills] = await Promise.all([workflowsP, getSkillSuggestions(query, options)])
  const matched = workflows.filter(
    (w) => !q || w.name.toLowerCase().includes(q) || w.displayName.toLowerCase().includes(q) || w.description.toLowerCase().includes(q),
  )
  return [...matched, ...skills]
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
