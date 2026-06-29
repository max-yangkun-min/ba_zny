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
  content: string
  title?: string
  /** Stable identity key for tab deduplication (e.g. file_path). Falls back to title. */
  key?: string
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
  | "skill-test"
  | "vibe-service"
  | "vibe-preview"
  | "vibe-access"
  | "solution-editor"
  | "vibe-board"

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
  /** All open artifact tabs */
  artifacts: PreviewTarget[]
  /** Index of the active tab (-1 if none) */
  activeArtifactIndex: number
  theme: ThemeValue

  setLeftPanelSize: (size: number) => void
  setRightPanelSize: (size: number) => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  setRightPanelCollapsed: (collapsed: boolean) => void
  toggleLeftPanel: () => void
  toggleRightPanel: () => void
  setActiveRightTab: (tab: ActiveRightTab) => void
  /** Add or update an artifact tab (matched by key/title). Opens the panel automatically. */
  pushArtifact: (target: PreviewTarget) => void
  /** Add or update an artifact tab with optional reveal/activate control. */
  upsertArtifact: (target: PreviewTarget, options?: UpsertArtifactOptions) => void
  /** Switch to a tab by index */
  setActiveArtifact: (index: number) => void
  /** Close a tab by index */
  closeArtifact: (index: number) => void
  /** Close a tab by stable key if it exists. */
  removeArtifactByKey: (key: string) => void
  /** Close all tabs and collapse panel */
  clearArtifacts: () => void
  /** Legacy single-target setter for backwards compat */
  setPreviewTarget: (target: PreviewTarget | null) => void
  setTheme: (theme: ThemeValue) => void
}

function removeArtifactAtIndex(state: UiState, index: number) {
  const next = state.artifacts.filter((_: PreviewTarget, i: number) => i !== index)
  let nextActive = state.activeArtifactIndex

  if (next.length === 0) {
    return { artifacts: [], activeArtifactIndex: -1, rightPanelCollapsed: true }
  }

  if (index < nextActive) {
    nextActive -= 1
  } else if (index === nextActive) {
    nextActive = Math.min(index, next.length - 1)
  }

  return { artifacts: next, activeArtifactIndex: nextActive }
}

function upsertArtifactState(state: UiState, target: PreviewTarget, options?: UpsertArtifactOptions) {
  const reveal = options?.reveal ?? true
  const activate = options?.activate ?? true
  const targetKey = target.key ?? target.title
  const applyUiState = (partial: {
    artifacts: PreviewTarget[]
    activeArtifactIndex?: number
  }) => ({
    ...partial,
    ...(reveal
      ? {
          rightPanelCollapsed: false,
          activeRightTab: "preview" as const,
          rightTabActivationId: state.rightTabActivationId + 1,
        }
      : {}),
  })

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
  artifacts: [],
  activeArtifactIndex: -1,
  theme: storedTheme,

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

  pushArtifact: (target) => set((state) => upsertArtifactState(state, target)),

  upsertArtifact: (target, options) => set((state) => upsertArtifactState(state, target, options)),

  setActiveArtifact: (index) => set({ activeArtifactIndex: index }),

  closeArtifact: (index) => set((state) => removeArtifactAtIndex(state, index)),

  removeArtifactByKey: (key) =>
    set((state) => {
      const index = state.artifacts.findIndex((artifact) => (artifact.key ?? artifact.title) === key)
      if (index < 0) return state
      return removeArtifactAtIndex(state, index)
    }),

  clearArtifacts: () => set({ artifacts: [], activeArtifactIndex: -1 }),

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
}))
