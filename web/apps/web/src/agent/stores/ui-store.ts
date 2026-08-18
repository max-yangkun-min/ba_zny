import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

type ThemeValue = "light" | "dark" | "system"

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
  markRightPanelTabUnread: (tab: string) => void
  clearRightPanelTabUnread: (tab: string) => void
  markPreviewArtifactUnread: (key: string) => void
  clearPreviewArtifactUnread: (key: string) => void
  activateLatestUnreadArtifact: () => void
  /** Add or update an artifact tab (matched by key/title). Opens the panel automatically. */
  pushArtifact: (target: PreviewTarget) => void
  /** Add or update an artifact tab with optional reveal/activate control. */
  upsertArtifact: (target: PreviewTarget, options?: UpsertArtifactOptions) => void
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
  setRightPanelAutoJump: (enabled) => set({ rightPanelAutoJump: enabled }),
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

  pushArtifact: (target) => set((state) => upsertArtifactState(state, target)),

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
