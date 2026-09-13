/**
 * 协同空间中央查看区的标签。
 *
 * 公屏固定是第一个、不可关，跟着大家走；自己点开的文件各占一个标签，只有自己
 * 看得到。两者分开而不是互相覆盖——不然"单独翻一眼别的文件"和"看大家正在演示
 * 什么"会互相打断。
 */

/** 公屏标签的固定 id。其余标签的 id 就是文件名。 */
export const PUBLIC_TAB = "__public__"

export interface TabState {
  /** 自己打开的文件，按打开顺序。 */
  tabs: string[]
  active: string
}

export const INITIAL_TABS: TabState = { tabs: [], active: PUBLIC_TAB }

/** 打开一个文件：已经开着就切过去，不重复开一个。 */
export function openTab(state: TabState, fileName: string): TabState {
  return {
    tabs: state.tabs.includes(fileName) ? state.tabs : [...state.tabs, fileName],
    active: fileName,
  }
}

/**
 * 关掉一个标签。
 *
 * 关掉的正是当前标签时回公屏——回到"大家在看什么"比跳到某个相邻标签更符合预期，
 * 后者还得解释为什么是左边那个而不是右边那个。
 */
export function closeTab(state: TabState, fileName: string): TabState {
  return {
    tabs: state.tabs.filter((tab) => tab !== fileName),
    active: state.active === fileName ? PUBLIC_TAB : state.active,
  }
}

/**
 * 当前标签实际显示哪个文件。
 *
 * 公屏为空（没人在演示）时返回 null，由界面给空态。
 */
export function shownFile(state: TabState, stageFile: string | null): string | null {
  return state.active === PUBLIC_TAB ? stageFile : state.active
}

/**
 * 文件被删掉之后清理标签。
 *
 * 留着一个指向不存在文件的标签，点开是空的，比标签直接消失更让人困惑。
 */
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
