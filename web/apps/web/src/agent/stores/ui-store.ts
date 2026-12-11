import { canRevealRightTab } from "../lib/right-tab-registry"
import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

type ThemeValue = "light" | "dark" | "system"
type SidebarModeValue = "expanded" | "rail"

const isBrowser = typeof window !== "undefined" && typeof document !== "undefined"

let styleTheme: "default" | "military" | "win98" | "zny" = "default"

let brandingThemeMode: "light" | "dark" | null = null

export function resolveEffectiveTheme(theme: ThemeValue): "light" | "dark" {
  if (styleTheme === "win98" || styleTheme === "zny") return "light"
  if (styleTheme === "default" && brandingThemeMode) return brandingThemeMode
  if (theme !== "system") return theme
  return isBrowser && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function applyTheme(theme: ThemeValue) {
  const effective = resolveEffectiveTheme(theme)
  if (isBrowser) document.documentElement.setAttribute("data-theme", effective)
  return effective
}

const storedTheme = isBrowser
  ? (localStorage.getItem("blade-theme") as ThemeValue | null) ?? "light"
  : "light"
applyTheme(storedTheme)

// 侧栏固定展开，不再记住图标窄轨。本地若还留着 rail，读出来就改回 expanded。
// expandedSize 可能还在 blade-sidebar-pref 里，桌面壳不再用它定宽度。
// UnifiedShell 固定 280px，拖动也不再写回这里。
// PanelGroup 不用 react-resizable-panels 自带的 autoSaveId，避免另一套宽度记录把固定宽度改回去。
const SIDEBAR_PREF_STORAGE_KEY = "blade-sidebar-pref"

interface StoredSidebarPref {
  sidebarMode: SidebarModeValue
  expandedSize?: number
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
    const pref: StoredSidebarPref = { sidebarMode: "expanded", expandedSize }
    if (parsed.sidebarMode === "rail") writeStoredSidebarPref(pref)
    return pref
  } catch {
    return null
  }
}

function writeStoredSidebarPref(pref: StoredSidebarPref) {
  if (!isBrowser) return
  try {
    localStorage.setItem(SIDEBAR_PREF_STORAGE_KEY, JSON.stringify(pref))
  } catch {
  }
}

const storedSidebarPref = readStoredSidebarPref()

if (isBrowser) {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    const current = useUiStore?.getState?.()?.theme
    if (current === "system") useUiStore.setState({ effectiveTheme: applyTheme("system") })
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
    | "resource-file"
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
  key?: string
  servePath?: string
  oldContent?: string
  bridgeSessionId?: string
  sourceUrl?: string
  revision?: number
}

export type ActiveRightTab =
  | "situation"
  | "preview"
  | "browser"
  | "phone"
  | "skill-test"
  | "vibe-service"
  | "vibe-preview"
  | "solution-editor"
  | "vibe-board"
  | "outline"

const RIGHT_TAB_STORAGE_KEY = "blade-right-tab"


export function readStoredRightTab(): string | null {
  if (!isBrowser) return null
  const stored = localStorage.getItem(RIGHT_TAB_STORAGE_KEY)
  return stored?.trim() ? stored : null
}

export function rememberRightTab(tab: string) {
  if (!isBrowser) return
  if (!tab.trim()) return
  localStorage.setItem(RIGHT_TAB_STORAGE_KEY, tab)
}


export type FilePreviewMode = "preview" | "source"

interface UpsertArtifactOptions {
  reveal?: boolean
  activate?: boolean
  source?: "user" | "system"
}

interface UiState extends ClientAwareState {
  leftPanelSize: number
  rightPanelSize: number
  leftPanelCollapsed: boolean
  rightPanelCollapsed: boolean
  activeRightTab: ActiveRightTab
  rightTabActivationId: number
  browserSelectedSessionId: string | null
  /**
   * 上次在哪次会话里看过手机画面。
   *
   * 与 `browserSelectedSessionId` 同一个存在的理由：切换会话后不该因为"上次
   * 停在手机页签"就把新会话也拉过去——那个会话可能根本没有手机。
   */
  phoneSelectedSessionId: string | null
  rightPanelAutoJump: boolean
  filePreviewVisible: boolean
  rightPanelUnreadTabs: string[]
  desktopSidebarMode: SidebarModeValue
  desktopSidebarExpandedSize: number | undefined
  stashedAutoJump: boolean
  autoJumpForcedOff: boolean
  artifacts: PreviewTarget[]
  activeArtifactIndex: number
  previewUnreadArtifactKeys: string[]
  filePreviewMode: FilePreviewMode
  mobilePreviewOpen: boolean
  /** Saved preference; the selected appearance may force a different display. */
  theme: ThemeValue
  effectiveTheme: "light" | "dark"

  setFilePreviewMode: (mode: FilePreviewMode) => void
  setLeftPanelSize: (size: number) => void
  setRightPanelSize: (size: number) => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  setRightPanelCollapsed: (collapsed: boolean) => void
  toggleLeftPanel: () => void
  toggleRightPanel: () => void
  revealRightTab: (tab: ActiveRightTab, sessionId?: string | null) => void
  setActiveRightTab: (tab: ActiveRightTab, sessionId?: string | null) => void
  clearBrowserSelection: () => void
  setRightPanelAutoJump: (enabled: boolean) => void
  setDesktopSidebarMode: (mode: SidebarModeValue) => void
  setDesktopSidebarExpandedSize: (size: number) => void
  forceAutoJumpOffForCollapse: () => void
  restoreAutoJumpIfForcedOff: () => void
  markRightTabUnread: (tab: string) => void
  markRightPanelTabUnread: (tab: string) => void
  clearRightPanelTabUnread: (tab: string) => void
  markPreviewArtifactUnread: (key: string) => void
  clearPreviewArtifactUnread: (key: string) => void
  activateLatestUnreadArtifact: () => void
  pushArtifact: (target: PreviewTarget, source: "user" | "system") => void
  upsertArtifact: (target: PreviewTarget, options?: UpsertArtifactOptions) => void
  setActiveArtifact: (index: number) => void
  setMobilePreviewOpen: (open: boolean) => void
  closeArtifact: (index: number) => void
  removeArtifactByKey: (key: string) => void
  clearArtifacts: () => void
  setPreviewTarget: (target: PreviewTarget | null) => void
  setTheme: (theme: ThemeValue) => void
}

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
      filePreviewMode: "preview" as const,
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
    filePreviewMode: getSelectedFilePreviewMode(state, next[nextActive]),
    previewUnreadArtifactKeys,
    rightPanelUnreadTabs: previewUnreadArtifactKeys.length === 0
      ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
      : state.rightPanelUnreadTabs,
  }
}

function getPreviewTargetKey(target: PreviewTarget) {
  return target.key ?? target.title ?? target.type
}

function getSelectedFilePreviewMode(state: UiState, target: PreviewTarget): FilePreviewMode {
  const current = state.artifacts[state.activeArtifactIndex]
  return current && getPreviewTargetKey(current) === getPreviewTargetKey(target)
    ? state.filePreviewMode
    : "preview"
}

function addUnique(values: string[], value: string) {
  return values.includes(value) ? values : [...values, value]
}

function upsertArtifactState(state: UiState, target: PreviewTarget, options?: UpsertArtifactOptions) {
  const reveal = options?.reveal ?? true
  const activate = options?.activate ?? true
  const targetKey = target.key ?? target.title
  const clearsUnread = Boolean(activate && targetKey && state.previewUnreadArtifactKeys.includes(targetKey))
  const applyUiState = (partial: {
    artifacts: PreviewTarget[]
    activeArtifactIndex?: number
  }) => {
    const nextUnread = clearsUnread
      ? state.previewUnreadArtifactKeys.filter((key) => key !== targetKey)
      : state.previewUnreadArtifactKeys
    const selected = partial.artifacts[partial.activeArtifactIndex ?? state.activeArtifactIndex]
    return {
      ...partial,
      filePreviewMode: selected && !(activate && options?.source === "user")
        ? getSelectedFilePreviewMode(state, selected)
        : "preview" as const,
      ...(clearsUnread
        ? {
            previewUnreadArtifactKeys: nextUnread,
            rightPanelUnreadTabs:
              nextUnread.length === 0
                ? state.rightPanelUnreadTabs.filter((tab) => tab !== "files")
                : state.rightPanelUnreadTabs,
          }
        : {}),
      ...(reveal && canRevealRightTab("files")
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

export const useUiStore = create<UiState>()((set, get) => ({
  ...createClientActions(set),
  leftPanelSize: 20,
  rightPanelSize: 25,
  leftPanelCollapsed: false,
  rightPanelCollapsed: false,
  activeRightTab: "situation",
  rightTabActivationId: 0,
  browserSelectedSessionId: null,
  phoneSelectedSessionId: null,
  rightPanelAutoJump: true,
  filePreviewVisible: false,
  desktopSidebarMode: storedSidebarPref?.sidebarMode ?? "expanded",
  desktopSidebarExpandedSize: storedSidebarPref?.expandedSize,
  stashedAutoJump: true,
  autoJumpForcedOff: false,
  rightPanelUnreadTabs: [],
  artifacts: [],
  activeArtifactIndex: -1,
  previewUnreadArtifactKeys: [],
  filePreviewMode: "preview",
  mobilePreviewOpen: false,
  theme: storedTheme,
  effectiveTheme: resolveEffectiveTheme(storedTheme),

  setFilePreviewMode: (mode) => set({ filePreviewMode: mode }),
  setLeftPanelSize: (size) => set({ leftPanelSize: size }),
  setRightPanelSize: (size) => set({ rightPanelSize: size }),
  setLeftPanelCollapsed: (collapsed) => set({ leftPanelCollapsed: collapsed }),
  setRightPanelCollapsed: (collapsed) => set({ rightPanelCollapsed: collapsed }),
  toggleLeftPanel: () => set((s) => ({ leftPanelCollapsed: !s.leftPanelCollapsed })),
  toggleRightPanel: () => set((s) => ({ rightPanelCollapsed: !s.rightPanelCollapsed })),
  setActiveRightTab: (tab, sessionId) => get().revealRightTab(tab, sessionId),
  revealRightTab: (tab, sessionId) =>
    set((state) => canRevealRightTab(tab) ? ({
      activeRightTab: tab,
      rightTabActivationId: state.rightTabActivationId + 1,
      ...(tab === "browser" && sessionId ? { browserSelectedSessionId: sessionId } : {}),
      ...(tab === "phone" && sessionId ? { phoneSelectedSessionId: sessionId } : {}),
    }) : {}),
  clearBrowserSelection: () => set({ browserSelectedSessionId: null }),
  setRightPanelAutoJump: (enabled) => set({ rightPanelAutoJump: enabled, autoJumpForcedOff: false }),
  setDesktopSidebarMode: (mode) =>
    set((state) => {
      void mode
      writeStoredSidebarPref({ sidebarMode: "expanded", expandedSize: state.desktopSidebarExpandedSize })
      return { desktopSidebarMode: "expanded" }
    }),
  setDesktopSidebarExpandedSize: (size) =>
    set((state) => {
      writeStoredSidebarPref({ sidebarMode: state.desktopSidebarMode, expandedSize: size })
      return { desktopSidebarExpandedSize: size }
    }),
  forceAutoJumpOffForCollapse: () => set((state) => forceAutoJumpOffState(state)),
  restoreAutoJumpIfForcedOff: () => set((state) => restoreAutoJumpIfForcedOffState(state)),
  markRightPanelTabUnread: (tab) => get().markRightTabUnread(tab),
  markRightTabUnread: (tab) =>
    set((state) => canRevealRightTab(tab) ? ({ rightPanelUnreadTabs: addUnique(state.rightPanelUnreadTabs, tab) }) : {}),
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
            filePreviewMode: getSelectedFilePreviewMode(state, state.artifacts[index]),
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

  upsertArtifact: (target, options) => set((state) => upsertArtifactState(state, target, options)),

  setActiveArtifact: (index) =>
    set((state) => {
      const artifact = state.artifacts[index]
      if (!artifact) return { activeArtifactIndex: index }
      const key = getPreviewTargetKey(artifact)
      const previewUnreadArtifactKeys = state.previewUnreadArtifactKeys.filter((item) => item !== key)
      return {
        activeArtifactIndex: index,
        filePreviewMode: getSelectedFilePreviewMode(state, artifact),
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
      return {
        artifacts: [target],
        activeArtifactIndex: 0,
        ...(canRevealRightTab("files") ? { rightPanelCollapsed: false, activeRightTab: "preview" as const } : {}),
        rightTabActivationId: state.rightTabActivationId + 1,
      }
    }),

  setTheme: (theme: ThemeValue) => {
    brandingThemeMode = null
    localStorage.setItem("blade-theme", theme)
    const effectiveTheme = applyTheme(theme)
    set({ theme, effectiveTheme })
  },
}))

export function setBrandingThemeMode(mode: "light" | "dark" | null) {
  const persisted = isBrowser ? localStorage.getItem("blade-theme") : null
  const explicitTheme = persisted === "light" || persisted === "dark" || persisted === "system" ? persisted : null
  brandingThemeMode = explicitTheme ? null : mode
  const nextTheme = explicitTheme ?? (styleTheme !== "default" ? storedTheme : mode) ?? storedTheme
  const effectiveTheme = applyTheme(nextTheme)
  useUiStore.setState({ theme: nextTheme, effectiveTheme })
}

/** Appearance styles own color and mode while preserving the user preference. */
export function setStyleTheme(theme: "default" | "military" | "win98" | "zny") {
  styleTheme = theme
  setBrandingThemeMode(brandingThemeMode)
}
