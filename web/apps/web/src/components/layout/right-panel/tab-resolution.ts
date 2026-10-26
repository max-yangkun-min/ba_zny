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
  hasPhonePreview = false,
  hasTaskBoard = false,
}: {
  hasPlan: boolean
  hasBrowserMirror: boolean
  hasPhonePreview?: boolean
  hasTaskBoard?: boolean
}): FileAreaTab[] {
  return [
    ...(hasPlan ? (["plan"] as FileAreaTab[]) : []),
    "preview",
    "code",
    ...(hasBrowserMirror ? (["browser"] as FileAreaTab[]) : []),
    // 手机画面紧跟浏览器：两者都是"用户在围观智能体在别的设备上操作"。
    ...(hasPhonePreview ? (["phone"] as FileAreaTab[]) : []),
    ...(hasTaskBoard ? (["board"] as FileAreaTab[]) : []),
  ]
}

export function resolveActivePlainFileAreaTab({
  storeTab,
  hasBrowserMirror,
  browserSelectedInSession = false,
  hasPhonePreview = false,
  phoneSelectedInSession = false,
  hasPlan,
  planTabActive,
  filePreviewMode,
  hasTaskBoard = false,
}: {
  storeTab: string
  hasBrowserMirror: boolean
  browserSelectedInSession?: boolean
  hasPhonePreview?: boolean
  phoneSelectedInSession?: boolean
  hasPlan: boolean
  planTabActive: boolean
  filePreviewMode: "preview" | "source"
  hasTaskBoard?: boolean
}): FileAreaTab {
  if ((storeTab === "board" || storeTab === "vibe-board") && hasTaskBoard) return "board"
  if (storeTab === "browser" && hasBrowserMirror && browserSelectedInSession) return "browser"
  if (storeTab === "phone" && hasPhonePreview && phoneSelectedInSession) return "phone"
  if (hasPlan && planTabActive) return "plan"
  return filePreviewMode === "source" ? "code" : "preview"
}
