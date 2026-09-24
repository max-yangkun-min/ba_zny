import type { FileAreaTab } from "../FileAreaTabBar"

/**
 * 决定右侧真正展示哪个页签。
 *
 * 优先级：当前选择（含用户记住的那个）→ 调用方给的默认落位建议 → 第一个可用页签。
 * 中间这一层是必需的：换会话后沿用上次选择很常见，而上次那个页签可能在这个会话
 * 根本不存在（记着「AI 正在使用电脑」但这个会话智能体还没开过浏览器）。
 * 少了它就会直接掉到第一个页签，把「有应用预览就落在预览、否则落在文件」那条
 * 默认判断整个跳过。
 */
export function resolveEffectiveTab(
  tab: string,
  validTabs: string[],
  defaultTab?: string,
): string {
  if (validTabs.includes(tab)) return tab
  if (defaultTab && validTabs.includes(defaultTab)) return defaultTab
  return validTabs[0] ?? "preview"
}

export function buildPlainFileAreaTabs({
  hasPlan,
  hasBrowserMirror,
  hasComputerMirror,
  hasTaskBoard = false,
}: {
  hasPlan: boolean
  hasBrowserMirror: boolean
  hasComputerMirror: boolean
  /** 这个对话真的派过后台任务才有看板，没派过不挂一个点开永远空着的页签。 */
  hasTaskBoard?: boolean
}): FileAreaTab[] {
  return [
    // 规划不属于文件区页签，但普通聊天进过规划模式后仍需要入口，否则是功能回退。
    ...(hasPlan ? (["plan"] as FileAreaTab[]) : []),
    "preview",
    "code",
    // 浏览器镜像：普通聊天会话也要能围观 agent 操作沙盒浏览器（health 可用时才显示）。
    ...(hasBrowserMirror ? (["browser"] as FileAreaTab[]) : []),
    // 电脑镜像：同浏览器，普通聊天会话也要能围观 agent 操作沙盒里的通用应用。
    ...(hasComputerMirror ? (["app-mirror"] as FileAreaTab[]) : []),
    // 这个对话派出去的后台任务和它们的进度。
    ...(hasTaskBoard ? (["board"] as FileAreaTab[]) : []),
    // 仪表盘/数据库/文件存储/设置 尚未实现，先隐藏；实现后再加回（FileAreaTabBar 已支持）。
  ]
}

export function resolveActivePlainFileAreaTab({
  storeTab,
  hasBrowserMirror,
  browserSelectedInSession = false,
  hasComputerMirror,
  hasPlan,
  planTabActive,
  filePreviewMode,
  hasTaskBoard = false,
}: {
  storeTab: string
  hasBrowserMirror: boolean
  browserSelectedInSession?: boolean
  hasComputerMirror: boolean
  hasPlan: boolean
  planTabActive: boolean
  filePreviewMode: "preview" | "source"
  hasTaskBoard?: boolean
}): FileAreaTab {
  if ((storeTab === "board" || storeTab === "vibe-board") && hasTaskBoard) return "board"
  if (storeTab === "browser" && hasBrowserMirror && browserSelectedInSession) return "browser"
  if (storeTab === "app-mirror" && hasComputerMirror) return "app-mirror"
  if (hasPlan && planTabActive) return "plan"
  return filePreviewMode === "source" ? "code" : "preview"
}
