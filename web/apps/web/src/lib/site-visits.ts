import { getBootstrappedClient } from "@/agent"
import type { SiteVisitsSummary } from "@blade-hq/agent-client"
import { create } from "zustand"

/**
 * 计入一次页面访问的落地页清单。按 `App.tsx` 的产品路由表逐条整理：
 * 重定向与创建跳板（`/`、`/studio`、`/history`、`/p/:id/service`…）、内部调试页
 * （`/chat-dev`、`/plan-dev`、`/debug/:sessionId`）、404、API 与静态资源都不在内，
 * 因此天然不会被统计。分享页和登录页属于内置 Web 访问，同样计入。
 *
 * 新增产品页面时必须同步补一条，否则该页面的访问不会出现在统计里。
 */
const COUNTED_PAGES: readonly string[] = [
  // 对话与新会话
  "/chat",
  "/chat/:sessionId",
  "/chat/groups/:groupId",
  // 会话、记忆与历史
  "/sessions",
  "/memories",
  "/history/:sessionId",
  "/agent-board",
  // 项目与软件工厂
  "/projects",
  "/projects/new",
  "/projects/list",
  "/projects/templates",
  "/projects/templates/:owner/:slug",
  "/p/:projectId",
  "/p/:projectId/agent_monitor",
  "/p/:projectId/chat",
  "/p/:projectId/chat/:sessionId",
  "/p/:projectId/files",
  "/p/:projectId/git",
  "/p/:projectId/members",
  "/p/:projectId/my-todos",
  "/p/:projectId/publish",
  "/p/:projectId/tasks",
  "/p/:projectId/tasks/:taskId",
  // 工作室
  "/studio/app-dev",
  "/studio/prod_agents",
  "/studio/prod_agents/:agentId",
  "/studio/prod_solution",
  "/studio/prod_solution/:prodSolutionId",
  "/studio/prod_users",
  "/studio/skill-editor",
  "/studio/solution-generate",
  // 技能、知识库与应用
  "/skills",
  "/knowledge",
  "/knowledge/:id",
  "/app-market",
  "/apps",
  "/app-mirror/:sessionId",
  // 解决方案：列表与新建是产品页；会话页是运行时主页面。
  // `/open-solution*` 与 `/*/replay/new` 是「建会话/建回放后自动跳转」的创建跳板，
  // 落地页已在清单里，这里不再计入（否则同一次访问会算两次）。
  "/sol/:solutionId",
  "/sol/:solutionId/new",
  "/sol/:solutionId/sess/:sessionId",
  "/solutions",
  "/scheduled",
  // 专业设计工作台（挂在外层路由，不经登录门，但属于产品页面）
  "/elite-design/:sessionId",
  "/p/:projectId/elite-design/:sessionId",
  "/sol/elite-design/sess/:sessionId",
  // 连接、设置与管理
  "/agent-cli/:daemonId",
  "/agent-cli/:daemonId/:runtimeId",
  "/roam/:daemonId",
  "/admin",
  "/settings/llm-obs",
  "/env",
  "/gis",
  "/gis/:sessionId",
  "/ship-attack",
  "/skill_test",
  // 分享页
  "/share/:token",
]

/**
 * 段级匹配：`:name` 匹配一个非空路径段，不做前缀匹配，因此 `/p/x/service`
 * 不会命中 `/p/:projectId/publish`，也不会命中 `/p/:projectId`。
 */
function matchesPage(pattern: string, pathname: string): boolean {
  const patternParts = pattern.split("/").filter(Boolean)
  const pathParts = pathname.split("/").filter(Boolean)
  if (patternParts.length !== pathParts.length) {
    return false
  }
  return patternParts.every((part, index) =>
    part.startsWith(":") ? pathParts[index].length > 0 : part === pathParts[index],
  )
}

function matchesAny(patterns: readonly string[], pathname: string): boolean {
  return patterns.some((pattern) => matchesPage(pattern, pathname))
}

export function isCountedPage(pathname: string): boolean {
  return matchesAny(COUNTED_PAGES, pathname)
}

/**
 * 统计条只在「新建会话」页展示（`/chat`，也就是首页那个还没进对话的输入框）。
 *
 * 会话页与分组页不展示：那两处是用户在干活的地方，全站计数对他没用，只是噪声。
 * 移动端同理——`MobileHomePage` 就是这一页的窄屏形态。
 */
const SITE_VISITS_PAGES: readonly string[] = ["/chat"]

export function showsSiteVisits(pathname: string): boolean {
  return matchesAny(SITE_VISITS_PAGES, pathname)
}

interface SiteVisitsStore {
  summary: SiteVisitsSummary | null
}

/**
 * 全站访问统计的共享状态：桌面/移动、标准/轻量布局消费同一份数据，
 * 导航上报返回的快照与 60 秒只读刷新都写这里，避免各自再请求一次。
 */
export const useSiteVisitsStore = create<SiteVisitsStore>(() => ({ summary: null }))

export function useSiteVisitsSummary(): SiteVisitsSummary | null {
  return useSiteVisitsStore((state) => state.summary)
}

/**
 * 并发响应可能倒序到达，用快照自带的 `as_of` 丢弃旧的那一份；
 * 时间戳解析失败时接受新值——宁可覆盖一次，也不要让统计停在旧快照上。
 */
function applySummary(summary: SiteVisitsSummary, current: SiteVisitsSummary | null): void {
  if (current) {
    const next = Date.parse(summary.as_of)
    const previous = Date.parse(current.as_of)
    if (Number.isFinite(next) && Number.isFinite(previous) && next < previous) {
      return
    }
  }
  useSiteVisitsStore.setState({ summary })
}

/** 只读刷新。首次失败保持隐藏，已有数据刷新失败保留上一次成功值。 */
export async function refreshSiteVisits(): Promise<void> {
  try {
    const summary = await getBootstrappedClient().siteVisits.summary()
    applySummary(summary, useSiteVisitsStore.getState().summary)
  } catch {
    // 统计失败不打断页面与聊天：不弹错、不写假零。
  }
}

/**
 * 上一次观察到的 pathname。同一路径的连续通知只算一次访问：React 严格模式会
 * 重放 effect，路由库也可能对同一次导航通知多轮；而 A → B → A 是三次真实访问，
 * 所以只比较"紧邻的上一次"，不对历史路径永久去重。
 */
let lastObservedPath: string | null = null

/** 已进入但还没计数的落地页。 */
let pendingPath: string | null = null

/**
 * 待计数那一页的代次。宽限计时器只在自己代次仍是最新时计数；取消、丢弃或换页
 * 都只是把代次推进一位，旧回调自然失效。
 */
let pendingGeneration = 0

/** 被判定为中间页的路径（由发起改写的代码标记）。 */
let hopPath: string | null = null

/**
 * 确认一页确实是"落地页"后才发出的宽限窗。应用内部的自动改写（会话改写为
 * `/sol/...`、草稿会话跳到项目会话）会在几十到几百毫秒内把中间路径换掉，
 * 因此进入一页后先等一小段再计数；这一页若被标记成中间页就不计它。
 * 实测改写决策约 0.4 秒，窗口取数倍余量；慢于窗口的改写仍会多计一次。
 */
const HOP_GRACE_MS = 1000

/**
 * 声明 `pathname` 这一页会被应用内部自动改写成别的地址：观察层不计这一跳，
 * 只计最终落地页。
 *
 * 只有发起改写的代码知道自己在改写，标记只能由它来做；跳板页（建会话/建回放后
 * 自动跳转）本身不在计入清单里，不需要标记。标记与改写发生在同一个 tick 里，
 * 因此它只会作用于这一页；宽限窗已过（这一页早已计数）时标记无从回收，也只是
 * 空操作。
 */
export function markHopNavigation(pathname: string): void {
  hopPath = pathname
}

function postPageView(): void {
  void getBootstrappedClient()
    .siteVisits.record()
    .then((summary) => {
      applySummary(summary, useSiteVisitsStore.getState().summary)
    })
    .catch(() => {
      // 队列满或统计存储不可用时服务端返回 503：不自动重试上报。
    })
}

/** 丢弃还没计数的落地页（它是被应用内部改写掉的中间页）。 */
function dropPending(): void {
  pendingGeneration++
  pendingPath = null
  hopPath = null
}

/** 把待计数的落地页立刻计掉（离开该页或宽限窗到期）。 */
function flushPending(): void {
  pendingGeneration++
  const path = pendingPath
  pendingPath = null
  hopPath = null
  if (path) {
    postPageView()
  }
}

/**
 * 页面访问的唯一上报入口：首屏加载与客户端导航共用它。上报失败不重试，也不影响
 * 页面；响应里的快照会顺带更新共享状态。
 *
 * 计数在宽限窗后或离开该页时发出：被应用内部改写的中间页丢弃，用户真正停留或
 * 继续导航的页面都会计一次，快速连续导航不会互相吞掉。
 */
export function reportPageView(pathname: string): void {
  if (lastObservedPath === pathname) {
    return
  }
  const left = pendingPath
  const marked = hopPath
  hopPath = null
  lastObservedPath = pathname
  if (left !== null) {
    if (marked === left) {
      // 上一页被声明为会被改写的中间路径：只计最终落地页。
      dropPending()
    } else {
      flushPending()
    }
  }
  // 未计入的页面同样要推进"上一次路径"：从调试页回到 /chat 是一次真实访问。
  if (!isCountedPage(pathname)) {
    return
  }
  if (marked === pathname) {
    // 桥接组件的 effect 先于本入口运行（子组件先于父组件），标记可能早于登记：
    // 这一页就是会被改写的中间页，直接不计它。
    return
  }
  pendingPath = pathname
  const generation = ++pendingGeneration
  setTimeout(() => {
    if (generation === pendingGeneration) {
      flushPending()
    }
  }, HOP_GRACE_MS)
}
