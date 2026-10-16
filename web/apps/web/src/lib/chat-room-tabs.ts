
export const PUBLIC_TAB = "__public__"

export interface TabState {
  tabs: string[]
  active: string
}

export const INITIAL_TABS: TabState = { tabs: [], active: PUBLIC_TAB }

export function openTab(state: TabState, fileName: string): TabState {
  return {
    tabs: state.tabs.includes(fileName) ? state.tabs : [...state.tabs, fileName],
    active: fileName,
  }
}

export function closeTab(state: TabState, fileName: string): TabState {
  return {
    tabs: state.tabs.filter((tab) => tab !== fileName),
    active: state.active === fileName ? PUBLIC_TAB : state.active,
  }
}

export function shownFile(state: TabState, stageFile: string | null): string | null {
  return state.active === PUBLIC_TAB ? stageFile : state.active
}

export function dropMissingTabs(state: TabState, existing: readonly string[]): TabState {
  const alive = new Set(existing)
  const tabs = state.tabs.filter((tab) => alive.has(tab))
  return {
    tabs,
    active: state.active !== PUBLIC_TAB && !alive.has(state.active)
      ? PUBLIC_TAB
      : state.active,
  }
}
