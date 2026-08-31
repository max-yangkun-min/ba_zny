import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

type ThemeValue = "light" | "dark" | "system"
/** 跟 components/layout/UnifiedShell.tsx 的 SidebarMode 结构相同，值集合一致即可，
    store 层不反向依赖组件层，不在这里 import 那边的类型。 */
type SidebarModeValue = "expanded" | "rail"

const isBrowser = typeof window !== "undefined" && typeof document !== "undefined"

export function resolveEffectiveTheme(theme: ThemeValue): "light" | "dark" {
  if (theme !== "system") return theme
  return isBrowser && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function applyTheme(theme: ThemeValue) {
  if (!isBrowser) return
  const effective = resolveEffectiveTheme(theme)
  document.documentElement.setAttribute("data-theme", effective)
}

// Initialize theme from localStorage before store creation
const storedTheme = isBrowser
  ? (localStorage.getItem("blade-theme") as ThemeValue | null) ?? "light"
  : "light"
applyTheme(storedTheme)

// 侧栏展开/图标栏、以及展开时的拖拽宽度都是用户偏好，跨浏览器刷新、重新登录都要
// 记住——只在用户真的手动切换/拖拽过才写盘，代码自己根据会话状态自动决定的展开/
// 收起不算数，不能把这类自动决策误存成"用户选择"。这是这份宽度记忆唯一的权威来源：
// UnifiedShell.tsx 里的 PanelGroup 不用 react-resizable-panels 自带的 autoSaveId——
// 两套互不知情的持久化并存时，谁先落地谁又被谁事后纠正，会在挂载时闪一下。
const SIDEBAR_PREF_STORAGE_KEY = "blade-sidebar-pref"

interface StoredSidebarPref {
  sidebarMode: SidebarModeValue
  /** 展开态下用户拖拽把手定的宽度（百分比，跟 Panel 的 size 单位一致）；没拖过就不存。 */
  expandedSize?: number
  /**
   * 用户是否显式选过展开/图标栏这个 mode（点顶栏折叠按钮、拖把手到折叠档）。
   * 跟 expandedSize 分开记：只拖过宽度、从没碰过展开/折叠本身的用户，这里
   * 应该还是 false——否则 userAdjustedSidebar 会被误置位，768–1359px 那条
   * "三栏放不下就自动收成图标栏"的规则会被误判成"用户已经手动锁定过"而跳过，
   * 用户从没选过 mode，行为却因为存在一条宽度记录就跨刷新变了。
   */
  modeAdjusted?: boolean
}

function readStoredSidebarPref(): StoredSidebarPref | null {
  if (!isBrowser) return null
  try {
    const raw = localStorage.getItem(SIDEBAR_PREF_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSidebarPref>
    if (parsed.sidebarMode !== "expanded" && parsed.sidebarMode !== "rail") return null
    const expandedSize =
      typeof parsed.expandedSize === "number" && Number.isFinite(parsed.expandedSize)
        ? parsed.expandedSize
        : undefined
    return { sidebarMode: parsed.sidebarMode, expandedSize, modeAdjusted: parsed.modeAdjusted === true }
  } catch {
    return null
  }
}

function writeStoredSidebarPref(pref: StoredSidebarPref) {
  if (!isBrowser) return
  try {
    localStorage.setItem(SIDEBAR_PREF_STORAGE_KEY, JSON.stringify(pref))
  } catch {
    // 隐私模式等场景 localStorage 不可用，静默跳过，只是这次不记忆，不影响功能。
  }
}

const storedSidebarPref = readStoredSidebarPref()

// Listen for system preference changes
if (isBrowser) {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    const current = useUiStore?.getState?.()?.theme
    if (current === "system") applyTheme("system")
  })
}

export interface PreviewTarget {
  type:
    | "file"
    | "markdown"
    | "image"
    | "url"
    | "html"
    | "resource-html"
    | "resource-uri"
    | "diff"
    | "pdf"
    | "docx"
    | "video"
    | "audio"
    | "download"
    | "card"
    | "excel"
    | "csv"
    | "ppt"
    | "sqlite"
    | "capture"
  content: string
  title?: string
  /** Stable identity key for tab deduplication (e.g. file_path). Falls back to title. */
  key?: string
  /** Workspace-relative path that may be loaded through the active session's /serve endpoint. */
  servePath?: string
  /** For diff type: the old content before edit */
  oldContent?: string
  /** Optional bridge session binding for resource iframes. */
  bridgeSessionId?: string
  /** Original source file URL when preview content uses a derived representation (e.g. PPT -> PDF). */
  sourceUrl?: string
  /** Changes when an artifact with the same key is updated in place. */
  revision?: number
}

export type ActiveRightTab =
  | "situation"
  | "preview"
  | "browser"
  | "app-mirror"
  | "skill-test"
  | "vibe-service"
  | "vibe-preview"
  | "solution-editor"
  | "vibe-board"
  | "elite-design"

const RIGHT_TAB_STORAGE_KEY = "blade-right-tab"

// 用户手动选过的右侧页签跨刷新、跨会话保留。不记住的话，每次打开会话都会被
// 「有预览就落在预览、否则落在文件」的默认判断拉回去，用户选的页签等于白选。
//
// 这里存的是页签栏上那个 id，比 ActiveRightTab 宽：「文件」「任务进度」「文件变更」
// 「版本记录」这些只在软件工厂工作区出现的页签走的是组件内的 localTab，压根不进
// activeRightTab。按 ActiveRightTab 过滤会把它们——尤其是最常用的「文件」——全挡掉。
// 记下来的值可能对当前会话无效（换了个没有该页签的会话），这由 resolveEffectiveTab
// 的落位优先级兜底，不在写入时限制。

/** 读取上次记住的右侧页签；没有记录时返回 null。 */
export function readStoredRightTab(): string | null {
  if (!isBrowser) return null
  const stored = localStorage.getItem(RIGHT_TAB_STORAGE_KEY)
  return stored?.trim() ? stored : null
}

/** 记录用户手动选择的右侧页签；自动跳转不调用它，只有用户点击才算数。 */
export function rememberRightTab(tab: string) {
  if (!isBrowser) return
  if (!tab.trim()) return
  localStorage.setItem(RIGHT_TAB_STORAGE_KEY, tab)
}

// 「专业设计」原型面板 URL 按会话持久化：一旦某会话（项目）有过 elite-design show，
// 就记进 localStorage，跨刷新保留，让专属页签持续存在（对齐 git 那种「有过就一直在」）。
const ELITE_DESIGN_URIS_STORAGE_KEY = "blade-elite-design-uris"
const ELITE_DESIGN_TRANSIENT_PARAMS = new Set(["mode", "tab", "play", "stories", "mods", "chat", "controls", "progress"])

export function sanitizeEliteDesignPreviewUri(uri: string): string {
  const trimmed = uri.trim()
  if (!trimmed) return trimmed
  try {
    const base = isBrowser ? window.location.origin : "http://blade.local"
    const url = new URL(trimmed, base)
    for (const key of ELITE_DESIGN_TRANSIENT_PARAMS) {
      url.searchParams.delete(key)
    }
    const query = url.searchParams.toString()
    const path = `${url.pathname}${query ? `?${query}` : ""}${url.hash}`
    return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? url.toString() : path
  } catch {
    return trimmed
  }
}

function readStoredEliteDesignUris(): Record<string, string> {
  if (!isBrowser) return {}
  try {
    const raw = localStorage.getItem(ELITE_DESIGN_URIS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.fromEntries(
          Object.entries(parsed as Record<string, string>)
            .filter(([, value]) => typeof value === "string" && value.trim())
            .map(([key, value]) => [key, sanitizeEliteDesignPreviewUri(value)]),
        )
      : {}
  } catch {
    return {}
  }
}

function persistEliteDesignUris(uris: Record<string, string>) {
  if (!isBrowser) return
  try {
    localStorage.setItem(ELITE_DESIGN_URIS_STORAGE_KEY, JSON.stringify(uris))
  } catch {
    /* ignore */
  }
}

/** 与 CollabEditorMode 的 preview/source 对齐（wysiwyg 仍由编辑器内部管理）。 */
export type FilePreviewMode = "preview" | "source"

interface UpsertArtifactOptions {
  reveal?: boolean
  activate?: boolean
  /**
   * 这次展开是不是用户直接点出来的（文件卡片、计划摘要卡片等），默认
   * "system"——大多数调用点是工具事件/会话初始化触发的自动展开，不算用户
   * 调整。"user" 时会额外把 userAdjustedFiles 置真，让展开状态跨会话保留
   * （不然切一次会话就被 use-session-layout-controller.ts 的默认布局收起）。
   */
  source?: "user" | "system"
}

interface UiState extends ClientAwareState {
  leftPanelSize: number
  rightPanelSize: number
  leftPanelCollapsed: boolean
  rightPanelCollapsed: boolean
  activeRightTab: ActiveRightTab
  rightTabActivationId: number
  rightPanelAutoJump: boolean
  rightPanelUnreadTabs: string[]
  /**
   * 聊天页侧栏展开/图标栏状态，以及"用户是否手动调整过侧栏折叠状态/文件区展开
   * 状态"——都放在这个跨组件生命周期存活的 store 里，而不是聊天页面组件内部
   * 的 state/ref：切换会话时 ChatRouteBridge 会先卸载 AppShell 短暂展示
   * "加载会话中..."再重新挂载目标会话，组件内部状态撑不过这次卸载/重挂载，
   * 用户刚手动收起的侧栏切一个会话就会被强制弹开。用户显式的选择应当跨会话
   * 保留，不随进入新会话被打回默认布局。
   */
  sidebarMode: SidebarModeValue
  /**
   * 用户在桌面宽度下最后一次显式选择的侧栏模式，只在真的是桌面宽度下的用户
   * 操作时才更新——跟上面 sidebarMode 分开，是因为 sidebarMode 还要兼职"当前
   * 实际渲染成什么样"，窄屏（UnifiedShell 的 isCompactScreen 断点）进入/离开
   * 时会被系统临时改写成 rail 再改回来。如果拿被临时改写过的 sidebarMode 当
   * "该恢复成什么"的依据，组件在窄屏期间发生一次卸载重挂载（比如切会话）就会
   * 把这次临时的 rail 误当成用户的桌面偏好记下来，离开窄屏后再也恢复不回去。
   */
  desktopSidebarMode: SidebarModeValue
  /**
   * 展开态下用户拖拽把手定的宽度（百分比），跟 desktopSidebarMode 一样只在桌面
   * 宽度下的用户操作才更新、跨会话重挂载保留。undefined 表示用户没拖过，用
   * Panel 自己的默认宽度。
   */
  desktopSidebarExpandedSize: number | undefined
  userAdjustedSidebar: boolean
  userAdjustedFiles: boolean
  /**
   * 折叠文件区时暂存用户当下的「自动跳转」选择，重新展开时按此恢复。同样放在
   * store 里而不是组件内部 ref：折叠状态本身已经跨会话保留，这份暂存值也得
   * 跟着跨会话保留，否则切一次会话就会在面板仍处于折叠态时把自动跳转错误地
   * 恢复成开，导致后台事件把用户手动关掉的文件区重新弹出来。
   */
  stashedAutoJump: boolean
  /**
   * 标记当前的自动跳转「关」是不是这次折叠造成的，只有这种情况下重新展开才
   * 需要把它恢复回暂存值——自动跳转如果是因为别的原因关闭的（比如用户在设置
   * 里显式关掉，或者面板本来就没被折叠过），展开面板不该替用户把它重新打开。
   */
  autoJumpForcedOff: boolean
  /**
   * sessionId → 该会话最近一次 blade elite-design show 的原型页面 URL。
   * 按会话持久化（localStorage）：一旦某会话有过，就一直保留，右侧专属「专业设计」
   * 页签持续存在、跨刷新不丢（对齐 git 那种「有过就一直在」）。
   */
  eliteDesignPreviewUris: Record<string, string>
  /** sessionId → 当前一次性播放 URL；不持久化，避免 play=1 污染普通进入。 */
  activeEliteDesignPreviewUris: Record<string, string>
  /** All open artifact tabs */
  artifacts: PreviewTarget[]
  /** Index of the active tab (-1 if none) */
  activeArtifactIndex: number
  previewUnreadArtifactKeys: string[]
  /** 文件区顶栏的「预览 / 代码」切换；由顶栏驱动，CollabEditor 受控消费。 */
  filePreviewMode: FilePreviewMode
  /** 移动端全屏文件预览是否打开；仅在用户主动点击文件卡/文件树时置 true，智能体自动展示文件不触发。 */
  mobilePreviewOpen: boolean
  theme: ThemeValue

  setFilePreviewMode: (mode: FilePreviewMode) => void
  setLeftPanelSize: (size: number) => void
  setRightPanelSize: (size: number) => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  setRightPanelCollapsed: (collapsed: boolean) => void
  toggleLeftPanel: () => void
  toggleRightPanel: () => void
  setActiveRightTab: (tab: ActiveRightTab) => void
  setRightPanelAutoJump: (enabled: boolean) => void
  setSidebarMode: (mode: SidebarModeValue) => void
  setUserAdjustedSidebar: (adjusted: boolean) => void
  setDesktopSidebarExpandedSize: (size: number) => void
  setUserAdjustedFiles: (adjusted: boolean) => void
  /**
   * 折叠/展开文件区时暂存、恢复自动跳转值的这套机制只属于顶栏折叠按钮自己的
   * "收起→展开"闭环，只有这两个 action 会读写 stashedAutoJump——展开/折叠面板
   * 本身（文件卡片、计划卡片、自动事件等）一律只是单纯的 setRightPanelCollapsed，
   * 不参与、也不需要参与这套协议。autoJumpForcedOff 例外：setRightPanelAutoJump
   * 每次显式写 rightPanelAutoJump 也会清掉它，因为那个标记的意义就是"当下的
   * false 值是不是折叠造成的"，一旦有人显式重写过这个值，标记就该失效——
   * 不是又开一个新协议，是同一件事在同一个写入点收口。
   */
  forceAutoJumpOffForCollapse: () => void
  restoreAutoJumpIfForcedOff: () => void
  markRightPanelTabUnread: (tab: string) => void
  clearRightPanelTabUnread: (tab: string) => void
  markPreviewArtifactUnread: (key: string) => void
  clearPreviewArtifactUnread: (key: string) => void
  activateLatestUnreadArtifact: () => void
  /**
   * Add or update an artifact tab (matched by key/title). Opens the panel automatically.
   * source 必须显式传："user" 是用户直接点出来的（文件卡片等），"system" 是工具
   * 事件/自动布局触发的——决定这次展开算不算 userAdjustedFiles，不能省略。
   */
  pushArtifact: (target: PreviewTarget, source: "user" | "system") => void
  /** Add or update an artifact tab with optional reveal/activate control. */
  upsertArtifact: (target: PreviewTarget, options?: UpsertArtifactOptions) => void
  /**
   * 不经过 pushArtifact 的直接展开动作（比如计划摘要卡片点开"查看规划详情"，
   * 只是切页签不是新增产物）——同样要标记用户已调整，不然切一次会话就被
   * 默认布局收起。
   */
  revealRightPanelFromUser: () => void
  /** Switch to a tab by index */
  setActiveArtifact: (index: number) => void
  /** 打开/关闭移动端全屏文件预览 */
  setMobilePreviewOpen: (open: boolean) => void
  /** Close a tab by index */
  closeArtifact: (index: number) => void
  /** Close a tab by stable key if it exists. */
  removeArtifactByKey: (key: string) => void
  /** Close all tabs and collapse panel */
  clearArtifacts: () => void
  /** Legacy single-target setter for backwards compat */
  setPreviewTarget: (target: PreviewTarget | null) => void
  setTheme: (theme: ThemeValue) => void
  /** 记录某会话最近一次 show 的原型 URL（持久化）；该会话的「专业设计」页签随即持续存在。 */
  setEliteDesignPreviewUri: (sessionId: string, uri: string) => void
  /** 设置当前一次性播放 URL；仅当前 app 生命周期有效。 */
  setActiveEliteDesignPreviewUri: (sessionId: string, uri: string | null) => void
}

/**
 * autoJump 暂存/恢复是顶栏折叠按钮自己的闭环，stashedAutoJump 只有这两个
 * 函数读写。autoJumpForcedOff 还有一个例外写入点：setRightPanelAutoJump
 * 每次显式改 rightPanelAutoJump 时也会清掉它（见那个 action 上的注释）——
 * 折叠时两件事要分开判断：
 * - rightPanelAutoJump 必须强制置为 false，且必须每次都做——不管此前是不是
 *   已经处于强制关闭状态。否则如果面板被别的入口（文件卡片等）重新打开过、
 *   用户又通过设置勾选把自动跳转重新打开，这次折叠会因为标记还是旧的 true
 *   而被跳过，导致自动跳转在面板刚被用户折叠后仍然生效。
 * - stashedAutoJump 只在"此前不是强制关闭状态"时才重新写入——不然这期间
 *   如果面板被别的入口重新打开过、rightPanelAutoJump 也没被显式改写过
 *   （forcedOff 因此没被清掉），再折叠一次会拿当下已经是 false 的自动跳转
 *   值，覆盖掉更早、更真实的暂存值，顶栏按钮后续展开就再也恢复不出用户
 *   真正的原始偏好；一旦期间 rightPanelAutoJump 被显式改写过，forcedOff
 *   已经被那次改写清掉，这里会自然走到"重新写入"分支，不需要额外判断。
 */
function forceAutoJumpOffState(state: UiState): Partial<UiState> {
  return {
    stashedAutoJump: state.autoJumpForcedOff ? state.stashedAutoJump : state.rightPanelAutoJump,
    autoJumpForcedOff: true,
    rightPanelAutoJump: false,
  }
}
function restoreAutoJumpIfForcedOffState(state: UiState): Partial<UiState> {
  if (!state.autoJumpForcedOff) return {}
  return { rightPanelAutoJump: state.stashedAutoJump, autoJumpForcedOff: false }
}

function removeArtifactAtIndex(state: UiState, index: number) {
  const removed = state.artifacts[index]
  const removedKey = removed ? getPreviewTargetKey(removed) : null
  const next = state.artifacts.filter((_: PreviewTarget, i: number) => i !== index)
  let nextActive = state.activeArtifactIndex

  if (next.length === 0) {
    return {
      artifacts: [],
      activeArtifactIndex: -1,
      previewUnreadArtifactKeys: [],
      rightPanelUnreadTabs: state.rightPanelUnreadTabs.filter((tab) => tab !== "files"),
      // 关掉最后一个预览页签是"没内容可看了"，不是用户主动折叠面板——只是
      // 单纯的 rightPanelCollapsed，不碰 autoJump 相关字段（那套暂存/恢复
      // 只属于顶栏折叠按钮自己的闭环，见上面 forceAutoJumpOffState 的注释）。
      rightPanelCollapsed: true,
    }
  }

  if (index < nextActive) {
    nextActive -= 1
  } else if (index === nextActive) {
    nextActive = Math.min(index, next.length - 1)
  }

  const previewUnreadArtifactKeys = removedKey
    ? state.previewUnreadArtifactKeys.filter((key) => key !== removedKey)
    : state.previewUnreadArtifactKeys

  return {
    artifacts: next,
    activeArtifactIndex: nextActive,
    previewUnreadArtifactKeys,
    rightPanelUnreadTabs: previewUnreadArtifactKeys.length === 0
      ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
      : state.rightPanelUnreadTabs,
  }
}

function getPreviewTargetKey(target: PreviewTarget) {
  return target.key ?? target.title ?? target.type
}

function addUnique(values: string[], value: string) {
  return values.includes(value) ? values : [...values, value]
}

function upsertArtifactState(state: UiState, target: PreviewTarget, options?: UpsertArtifactOptions) {
  const reveal = options?.reveal ?? true
  const activate = options?.activate ?? true
  const targetKey = target.key ?? target.title
  // 激活某个文件即视为“已读”：清掉它的未读标记（文件树蓝点、文件页红点随之消失）。
  const clearsUnread = Boolean(activate && targetKey && state.previewUnreadArtifactKeys.includes(targetKey))
  const applyUiState = (partial: {
    artifacts: PreviewTarget[]
    activeArtifactIndex?: number
  }) => {
    const nextUnread = clearsUnread
      ? state.previewUnreadArtifactKeys.filter((key) => key !== targetKey)
      : state.previewUnreadArtifactKeys
    return {
      ...partial,
      ...(clearsUnread
        ? {
            previewUnreadArtifactKeys: nextUnread,
            rightPanelUnreadTabs:
              nextUnread.length === 0
                ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
                : state.rightPanelUnreadTabs,
          }
        : {}),
      ...(reveal
        ? {
            rightPanelCollapsed: false,
            activeRightTab: "preview" as const,
            rightTabActivationId: state.rightTabActivationId + 1,
            ...(options?.source === "user" ? { userAdjustedFiles: true } : {}),
          }
        : {}),
    }
  }

  const existing = state.artifacts.findIndex((artifact) => targetKey && (artifact.key ?? artifact.title) === targetKey)
  if (existing >= 0) {
    const updated = [...state.artifacts]
    updated[existing] = target
    return applyUiState({
      artifacts: updated,
      activeArtifactIndex: activate ? existing : state.activeArtifactIndex,
    })
  }

  const next = [...state.artifacts, target]
  return applyUiState({
    artifacts: next,
    activeArtifactIndex: activate ? next.length - 1 : state.activeArtifactIndex >= 0 ? state.activeArtifactIndex : 0,
  })
}

export const useUiStore = create<UiState>()((set) => ({
  ...createClientActions(set),
  leftPanelSize: 20,
  rightPanelSize: 25,
  leftPanelCollapsed: false,
  rightPanelCollapsed: false,
  activeRightTab: "situation",
  rightTabActivationId: 0,
  rightPanelAutoJump: true,
  sidebarMode: storedSidebarPref?.sidebarMode ?? "expanded",
  desktopSidebarMode: storedSidebarPref?.sidebarMode ?? "expanded",
  desktopSidebarExpandedSize: storedSidebarPref?.expandedSize,
  userAdjustedSidebar: storedSidebarPref?.modeAdjusted === true,
  userAdjustedFiles: false,
  stashedAutoJump: true,
  autoJumpForcedOff: false,
  rightPanelUnreadTabs: [],
  eliteDesignPreviewUris: readStoredEliteDesignUris(),
  activeEliteDesignPreviewUris: {},
  artifacts: [],
  activeArtifactIndex: -1,
  previewUnreadArtifactKeys: [],
  filePreviewMode: "preview",
  mobilePreviewOpen: false,
  theme: storedTheme,

  setFilePreviewMode: (mode) => set({ filePreviewMode: mode }),
  setLeftPanelSize: (size) => set({ leftPanelSize: size }),
  setRightPanelSize: (size) => set({ rightPanelSize: size }),
  setLeftPanelCollapsed: (collapsed) => set({ leftPanelCollapsed: collapsed }),
  setRightPanelCollapsed: (collapsed) => set({ rightPanelCollapsed: collapsed }),
  toggleLeftPanel: () => set((s) => ({ leftPanelCollapsed: !s.leftPanelCollapsed })),
  toggleRightPanel: () => set((s) => ({ rightPanelCollapsed: !s.rightPanelCollapsed })),
  setActiveRightTab: (tab) =>
    set((state) => ({
      activeRightTab: tab,
      rightTabActivationId: state.rightTabActivationId + 1,
    })),
  // 不管调用方是设置里的勾选框、切换标签页的未读接管、还是激活产物，只要显式
  // 写了这个值就清掉 autoJumpForcedOff——道理是这个标记的唯一意义是"当下这个
  // false 值是不是折叠造成的、展开时该不该恢复暂存值"；只要 rightPanelAutoJump
  // 被这个 action 重新写过，当下的值就已经是最新的事实，不该再被更早的暂存值
  // 盖回去。真正需要"折叠时暂存、展开时恢复"的只有 forceAutoJumpOffForCollapse/
  // restoreAutoJumpIfForcedOff 那条闭环自己，它们不经过这里。之前给设置勾选框
  // 单独开过一个 setRightPanelAutoJumpFromUser，后来发现标签页/产物激活这些
  // 入口也需要同样的行为——每个入口单独判断"算不算用户表态"只会不断漏，不如
  // 把这条规则收到唯一的写入点上，调用方不用关心。
  setRightPanelAutoJump: (enabled) => set({ rightPanelAutoJump: enabled, autoJumpForcedOff: false }),
  setSidebarMode: (mode) => set({ sidebarMode: mode }),
  // 调用方负责只在真的是桌面宽度下的用户操作时才传 true——窄屏（手机抽屉式
  // 侧栏）切换不代表桌面偏好，不该覆盖 desktopSidebarMode/落盘的记忆。
  setUserAdjustedSidebar: (adjusted) =>
    set((state) => {
      if (adjusted) {
        writeStoredSidebarPref({
          sidebarMode: state.sidebarMode,
          expandedSize: state.desktopSidebarExpandedSize,
          modeAdjusted: true,
        })
        return { userAdjustedSidebar: adjusted, desktopSidebarMode: state.sidebarMode }
      }
      return { userAdjustedSidebar: adjusted }
    }),
  // 用户拖拽把手定的展开宽度，跟 setUserAdjustedSidebar 分开：拖宽度不改变
  // 展开/图标栏这个 mode，不需要经过它，也不该把 modeAdjusted 提前置成 true——
  // 只拖过宽度、没碰过展开/折叠本身的用户，userAdjustedSidebar 该保持原状。
  setDesktopSidebarExpandedSize: (size) =>
    set((state) => {
      writeStoredSidebarPref({
        sidebarMode: state.desktopSidebarMode,
        expandedSize: size,
        modeAdjusted: state.userAdjustedSidebar,
      })
      return { desktopSidebarExpandedSize: size }
    }),
  setUserAdjustedFiles: (adjusted) => set({ userAdjustedFiles: adjusted }),
  forceAutoJumpOffForCollapse: () => set((state) => forceAutoJumpOffState(state)),
  restoreAutoJumpIfForcedOff: () => set((state) => restoreAutoJumpIfForcedOffState(state)),
  markRightPanelTabUnread: (tab) =>
    set((state) => ({ rightPanelUnreadTabs: addUnique(state.rightPanelUnreadTabs, tab) })),
  clearRightPanelTabUnread: (tab) =>
    set((state) => ({
      rightPanelUnreadTabs: state.rightPanelUnreadTabs.filter((item) => item !== tab),
    })),
  markPreviewArtifactUnread: (key) =>
    set((state) => ({
      previewUnreadArtifactKeys: addUnique(state.previewUnreadArtifactKeys, key),
    })),
  clearPreviewArtifactUnread: (key) =>
    set((state) => {
      const previewUnreadArtifactKeys = state.previewUnreadArtifactKeys.filter((item) => item !== key)
      return {
        previewUnreadArtifactKeys,
        rightPanelUnreadTabs: previewUnreadArtifactKeys.length === 0
          ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
          : state.rightPanelUnreadTabs,
      }
    }),
  activateLatestUnreadArtifact: () =>
    set((state) => {
      for (let index = state.artifacts.length - 1; index >= 0; index -= 1) {
        const key = getPreviewTargetKey(state.artifacts[index])
        if (state.previewUnreadArtifactKeys.includes(key)) {
          const previewUnreadArtifactKeys = state.previewUnreadArtifactKeys.filter((item) => item !== key)
          return {
            activeArtifactIndex: index,
            previewUnreadArtifactKeys,
            rightPanelUnreadTabs: previewUnreadArtifactKeys.length === 0
              ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
              : state.rightPanelUnreadTabs,
          }
        }
      }
      return state
    }),

  pushArtifact: (target, source) => set((state) => upsertArtifactState(state, target, { source })),
  revealRightPanelFromUser: () => set({ rightPanelCollapsed: false, userAdjustedFiles: true }),

  upsertArtifact: (target, options) => set((state) => upsertArtifactState(state, target, options)),

  setActiveArtifact: (index) =>
    set((state) => {
      const artifact = state.artifacts[index]
      const key = artifact ? getPreviewTargetKey(artifact) : null
      if (!key) return { activeArtifactIndex: index }
      const previewUnreadArtifactKeys = state.previewUnreadArtifactKeys.filter((item) => item !== key)
      return {
        activeArtifactIndex: index,
        previewUnreadArtifactKeys,
        rightPanelUnreadTabs: previewUnreadArtifactKeys.length === 0
          ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
          : state.rightPanelUnreadTabs,
      }
    }),

  setMobilePreviewOpen: (open) => set({ mobilePreviewOpen: open }),

  closeArtifact: (index) => set((state) => removeArtifactAtIndex(state, index)),

  removeArtifactByKey: (key) =>
    set((state) => {
      const index = state.artifacts.findIndex((artifact) => (artifact.key ?? artifact.title) === key)
      if (index < 0) return state
      return removeArtifactAtIndex(state, index)
    }),

  clearArtifacts: () =>
    set((state) => ({
      artifacts: [],
      activeArtifactIndex: -1,
      previewUnreadArtifactKeys: [],
      rightPanelUnreadTabs: state.rightPanelUnreadTabs.filter((tab) => tab !== "files"),
    })),

  setPreviewTarget: (target: PreviewTarget | null) =>
    set((state) => {
      if (target === null) {
        return { artifacts: [], activeArtifactIndex: -1 }
      }
      // Push as single artifact
      return {
        artifacts: [target],
        activeArtifactIndex: 0,
        rightPanelCollapsed: false,
        activeRightTab: "preview",
        rightTabActivationId: state.rightTabActivationId + 1,
      }
    }),

  setTheme: (theme: ThemeValue) => {
    localStorage.setItem("blade-theme", theme)
    applyTheme(theme)
    set({ theme })
  },

  setEliteDesignPreviewUri: (sessionId, uri) =>
    set((state) => {
      const sanitized = sanitizeEliteDesignPreviewUri(uri)
      if (!sessionId || !sanitized || state.eliteDesignPreviewUris[sessionId] === sanitized) return {}
      const next = { ...state.eliteDesignPreviewUris, [sessionId]: sanitized }
      persistEliteDesignUris(next)
      return { eliteDesignPreviewUris: next }
    }),

  setActiveEliteDesignPreviewUri: (sessionId, uri) =>
    set((state) => {
      if (!sessionId) return {}
      if (!uri) {
        if (!state.activeEliteDesignPreviewUris[sessionId]) return {}
        const next = { ...state.activeEliteDesignPreviewUris }
        delete next[sessionId]
        return { activeEliteDesignPreviewUris: next }
      }
      if (state.activeEliteDesignPreviewUris[sessionId] === uri) return {}
      return { activeEliteDesignPreviewUris: { ...state.activeEliteDesignPreviewUris, [sessionId]: uri } }
    }),
}))
