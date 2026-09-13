import { describe, expect, it } from "vitest"

import {
  INITIAL_TABS,
  PUBLIC_TAB,
  closeTab,
  dropMissingTabs,
  openTab,
  shownFile,
} from "./chat-room-tabs"

describe("openTab", () => {
  it("默认停在公屏", () => {
    expect(INITIAL_TABS).toEqual({ tabs: [], active: PUBLIC_TAB })
  })

  it("打开一个文件会切过去", () => {
    expect(openTab(INITIAL_TABS, "a.pdf")).toEqual({
      tabs: ["a.pdf"],
      active: "a.pdf",
    })
  })

  it("已经开着的不重复开，只切过去", () => {
    const twice = openTab(openTab(INITIAL_TABS, "a.pdf"), "b.md")
    expect(openTab(twice, "a.pdf")).toEqual({
      tabs: ["a.pdf", "b.md"],
      active: "a.pdf",
    })
  })
})

describe("closeTab", () => {
  it("关掉当前标签回公屏", () => {
    // 跳到相邻标签还得解释为什么是左边那个；回公屏是唯一不需要解释的选择。
    const state = openTab(openTab(INITIAL_TABS, "a.pdf"), "b.md")
    expect(closeTab(state, "b.md")).toEqual({ tabs: ["a.pdf"], active: PUBLIC_TAB })
  })

  it("关掉别的标签不影响当前选中", () => {
    const state = openTab(openTab(INITIAL_TABS, "a.pdf"), "b.md")
    expect(closeTab(state, "a.pdf")).toEqual({ tabs: ["b.md"], active: "b.md" })
  })
})

describe("shownFile", () => {
  it("公屏标签显示大家在看的那个", () => {
    expect(shownFile(INITIAL_TABS, "共享.pdf")).toBe("共享.pdf")
  })

  it("没人演示时公屏为空", () => {
    expect(shownFile(INITIAL_TABS, null)).toBeNull()
  })

  it("自己的标签显示自己那个，不受公屏影响", () => {
    const state = openTab(INITIAL_TABS, "我的.md")
    expect(shownFile(state, "共享.pdf")).toBe("我的.md")
  })
})

describe("dropMissingTabs", () => {
  it("文件被删掉后对应标签消失", () => {
    const state = openTab(openTab(INITIAL_TABS, "a.pdf"), "b.md")
    expect(dropMissingTabs(state, ["a.pdf"])).toEqual({
      tabs: ["a.pdf"],
      active: PUBLIC_TAB,
    })
  })

  it("当前标签还在就不动它", () => {
    const state = openTab(INITIAL_TABS, "a.pdf")
    expect(dropMissingTabs(state, ["a.pdf", "b.md"])).toEqual(state)
  })

  it("公屏永远不会被清掉", () => {
    expect(dropMissingTabs(INITIAL_TABS, [])).toEqual(INITIAL_TABS)
  })
})
