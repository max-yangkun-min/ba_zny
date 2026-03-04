import { create } from "zustand"

export interface PreviewTarget {
  type: "file" | "markdown" | "image" | "url"
  content: string
  title?: string
}

interface UiState {
  leftPanelSize: number
  rightPanelSize: number
  leftPanelCollapsed: boolean
  rightPanelCollapsed: boolean
  previewTarget: PreviewTarget | null
  theme: "light" | "dark" | "system"

  setLeftPanelSize: (size: number) => void
  setRightPanelSize: (size: number) => void
  toggleLeftPanel: () => void
  toggleRightPanel: () => void
  setPreviewTarget: (target: PreviewTarget | null) => void
  setTheme: (theme: "light" | "dark" | "system") => void
}

export const useUiStore = create<UiState>()((set) => ({
  leftPanelSize: 20,
  rightPanelSize: 25,
  leftPanelCollapsed: false,
  rightPanelCollapsed: true,
  previewTarget: null,
  theme: "system",

  setLeftPanelSize: (size) => set({ leftPanelSize: size }),
  setRightPanelSize: (size) => set({ rightPanelSize: size }),
  toggleLeftPanel: () => set((s) => ({ leftPanelCollapsed: !s.leftPanelCollapsed })),
  toggleRightPanel: () => set((s) => ({ rightPanelCollapsed: !s.rightPanelCollapsed })),
  setPreviewTarget: (target) =>
    set({ previewTarget: target, rightPanelCollapsed: target === null }),
  setTheme: (theme) => set({ theme }),
}))
