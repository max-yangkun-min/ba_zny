import { create } from "zustand"

type ThemeValue = "light" | "dark" | "system"

const isBrowser = typeof window !== "undefined" && typeof document !== "undefined"

function resolveEffectiveTheme(theme: ThemeValue): "light" | "dark" {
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
  ? (localStorage.getItem("blade-theme") as ThemeValue | null) ?? "dark"
  : "dark"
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
    | "diff"
    | "pdf"
    | "docx"
    | "card"
    | "excel"
    | "csv"
  content: string
  title?: string
  /** Stable identity key for tab deduplication (e.g. file_path). Falls back to title. */
  key?: string
  /** For diff type: the old content before edit */
  oldContent?: string
}

export type ActiveRightTab = "situation" | "preview" | "skill-test" | "vibe-service" | "vibe-preview"

interface UiState {
  leftPanelSize: number
  rightPanelSize: number
  leftPanelCollapsed: boolean
  rightPanelCollapsed: boolean
  activeRightTab: ActiveRightTab
  /** All open artifact tabs */
  artifacts: PreviewTarget[]
  /** Index of the active tab (-1 if none) */
  activeArtifactIndex: number
  theme: ThemeValue

  setLeftPanelSize: (size: number) => void
  setRightPanelSize: (size: number) => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  toggleLeftPanel: () => void
  toggleRightPanel: () => void
  setActiveRightTab: (tab: ActiveRightTab) => void
  /** Add or update an artifact tab (matched by title). Opens the panel automatically. */
  pushArtifact: (target: PreviewTarget) => void
  /** Switch to a tab by index */
  setActiveArtifact: (index: number) => void
  /** Close a tab by index */
  closeArtifact: (index: number) => void
  /** Close all tabs and collapse panel */
  clearArtifacts: () => void
  /** Legacy single-target setter for backwards compat */
  setPreviewTarget: (target: PreviewTarget | null) => void
  setTheme: (theme: ThemeValue) => void
}

export const useUiStore = create<UiState>()((set) => ({
  leftPanelSize: 20,
  rightPanelSize: 25,
  leftPanelCollapsed: false,
  rightPanelCollapsed: false,
  activeRightTab: "situation",
  artifacts: [],
  activeArtifactIndex: -1,
  theme: storedTheme,

  setLeftPanelSize: (size) => set({ leftPanelSize: size }),
  setRightPanelSize: (size) => set({ rightPanelSize: size }),
  setLeftPanelCollapsed: (collapsed) => set({ leftPanelCollapsed: collapsed }),
  toggleLeftPanel: () => set((s) => ({ leftPanelCollapsed: !s.leftPanelCollapsed })),
  toggleRightPanel: () => set((s) => ({ rightPanelCollapsed: !s.rightPanelCollapsed })),
  setActiveRightTab: (tab) => set({ activeRightTab: tab }),

  pushArtifact: (target) =>
    set((s) => {
      const targetKey = target.key ?? target.title
      const existing = s.artifacts.findIndex((a) => targetKey && (a.key ?? a.title) === targetKey)
      if (existing >= 0) {
        // Update existing tab
        const updated = [...s.artifacts]
        updated[existing] = target
        return {
          artifacts: updated,
          activeArtifactIndex: existing,
          rightPanelCollapsed: false,
          activeRightTab: "preview",
        }
      }
      const next = [...s.artifacts, target]
      return {
        artifacts: next,
        activeArtifactIndex: next.length - 1,
        rightPanelCollapsed: false,
        activeRightTab: "preview",
      }
    }),

  setActiveArtifact: (index) => set({ activeArtifactIndex: index }),

  closeArtifact: (index) =>
    set((s) => {
      const next = s.artifacts.filter((_: PreviewTarget, i: number) => i !== index)
      let nextActive = s.activeArtifactIndex
      if (next.length === 0) {
        return { artifacts: [], activeArtifactIndex: -1, rightPanelCollapsed: true }
      }
      if (index <= nextActive) {
        nextActive = Math.max(0, nextActive - 1)
      }
      return { artifacts: next, activeArtifactIndex: nextActive }
    }),

  clearArtifacts: () => set({ artifacts: [], activeArtifactIndex: -1 }),

  setPreviewTarget: (target: PreviewTarget | null) =>
    set(() => {
      if (target === null) {
        return { artifacts: [], activeArtifactIndex: -1 }
      }
      // Push as single artifact
      return {
        artifacts: [target],
        activeArtifactIndex: 0,
        rightPanelCollapsed: false,
        activeRightTab: "preview",
      }
    }),

  setTheme: (theme: ThemeValue) => {
    localStorage.setItem("blade-theme", theme)
    applyTheme(theme)
    set({ theme })
  },
}))
