import { create } from "zustand"

export type SidebarDisplay = "groups" | "time" | "flat"
export interface SidebarView { display: SidebarDisplay; showSdk: boolean; groupsCollapsed: boolean }
const DEFAULT_VIEW: SidebarView = { display: "groups", showSdk: false, groupsCollapsed: false }
const storageKey = (userId: string) => `blade-sidebar-view:${userId}`

function readView(userId: string): SidebarView {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(userId)) ?? "null")
    return {
      display: ["groups", "time", "flat"].includes(saved?.display) ? saved.display : "groups",
      showSdk: saved?.showSdk === true,
      groupsCollapsed: saved?.groupsCollapsed === true,
    }
  } catch { return DEFAULT_VIEW }
}

export const useSidebarViewStore = create<{
  views: Record<string, SidebarView>
  update: (userId: string, change: Partial<SidebarView>) => void
}>((set, get) => ({
  views: {},
  update: (userId, change) => {
    const view = { ...(get().views[userId] ?? readView(userId)), ...change }
    try { localStorage.setItem(storageKey(userId), JSON.stringify(view)) } catch {   }
    set({ views: { ...get().views, [userId]: view } })
  },
}))

export function getSidebarView(userId: string): SidebarView {
  return useSidebarViewStore.getState().views[userId] ?? readView(userId)
}
