import { describe, expect, it } from "vitest"
import {
  contextProjectionData,
  getContextDisplayState,
  getContextGroupDisplayState,
  groupAdjacentContextRuns,
} from "../src/schemas/context"

function context(kind: string) {
  const value = contextProjectionData({
    context_kind: kind,
    context_key: "key",
    context_name: kind,
    context_order: 100,
    context_action: "published",
    context_revision: "sha256:1",
    sources: [],
  })
  if (!value) throw new Error("invalid Context fixture")
  return value
}

describe("Context display mapping", () => {
  it.each([
    ["agent-instructions", "项目说明"],
    ["skill-catalog", "可用能力"],
    ["runtime-context", "当前工作环境"],
    ["workspace-context", "当前工作区环境"],
  ])("maps %s to business title", (kind, title) => {
    const display = getContextDisplayState(context(kind))

    expect(display.title).toBe(title)
    expect(`${display.title}${display.summary}${display.detail}`).not.toMatch(
      /source\.kind|revision|role merge|published|retained/,
    )
  })
})

describe("连续 Context 分组", () => {
  it("空序列没有分组", () => {
    expect(groupAdjacentContextRuns([])).toEqual([])
  })

  it("单条 Context 自成一组", () => {
    expect(groupAdjacentContextRuns([null, "runtime-context", null])).toEqual([[1]])
  })

  it("连续多条合成一组", () => {
    expect(
      groupAdjacentContextRuns(["a", "b", "c"]),
    ).toEqual([[0, 1, 2]])
  })

  it("被非 Context 项打断时分成多组", () => {
    expect(
      groupAdjacentContextRuns(["a", "b", null, "c", null, null, "d", "e"]),
    ).toEqual([[0, 1], [3], [6, 7]])
  })

  it("单条分组直接复用单条的标题和状态", () => {
    const single = context("skill-catalog")
    const group = getContextGroupDisplayState([single])
    expect(group.count).toBe(1)
    expect(group.title).toBe(getContextDisplayState(single).title)
  })

  it("多条分组的摘要区分已更新与已停用", () => {
    const published = context("runtime-context")
    const removed = contextProjectionData({
      context_kind: "skill-catalog",
      context_key: "available-skills",
      context_name: "skill-catalog",
      context_order: 530,
      context_action: "removed",
      context_revision: "sha256:2",
      sources: [],
    })
    if (!removed) throw new Error("invalid Context fixture")
    const group = getContextGroupDisplayState([published, published, removed])
    expect(group.count).toBe(3)
    expect(group.summary).toContain("2 项已更新")
    expect(group.summary).toContain("1 项已停用")
  })
})
