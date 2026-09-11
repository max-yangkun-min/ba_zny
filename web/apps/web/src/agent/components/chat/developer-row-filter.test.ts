// @vitest-environment jsdom

import { describe, expect, it } from "vitest"
import {
  buildDeveloperRowIndex,
  filterDeveloperRows,
  openAncestorDetails,
  type DeveloperRow,
} from "./developer-row-filter"
import type { TurnProjection } from "../../schemas/projection"

function turn(overrides: Partial<TurnProjection>): TurnProjection {
  return {
    id: "turn-1",
    sequence: 1,
    turn_id: "turn-1",
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [],
    ...overrides,
  } as TurnProjection
}

function toolCall(id: string) {
  return {
    id,
    tool_name: "fork:Agent",
    display_name: "子智能体",
    arguments: "{}",
    status: "done" as const,
  }
}

describe("开发者记录表过滤", () => {
  // root: 用户消息 → assistant(tool: agent-1) → 子 loop 的 turn
  const rootTurns = [
    turn({ turn_id: "u1", role: "user" }),
    turn({ turn_id: "a1", tool_calls: [toolCall("agent-1")] }),
    turn({ turn_id: "a2", tool_calls: [toolCall("other-1")] }),
  ]
  const childTurns = [turn({ turn_id: "c1", loop_id: "agent:aa", tool_calls: [toolCall("call-in-child")] })]
  const rows: DeveloperRow[] = rootTurns.map((item) => ({
    key: item.turn_id,
    showDivider: false,
    turn: item,
  }))
  const index = buildDeveloperRowIndex({
    rows,
    childTurnsByToolCallId: new Map([["agent-1", childTurns]]),
  })

  it("无命中时保留全部行", () => {
    const filter = filterDeveloperRows(rows, index, { turnIds: [], toolCallIds: [] })
    expect([...filter.visibleKeys].sort()).toEqual(["a1", "a2", "u1"])
  })

  it("命中深层子记录时保留承载它的父行，其余行过滤掉", () => {
    const filter = filterDeveloperRows(rows, index, {
      turnIds: ["c1"],
      toolCallIds: [],
    })
    expect([...filter.visibleKeys]).toEqual(["a1"])
  })

  it("命中子记录内部的工具调用同样保留父行", () => {
    const filter = filterDeveloperRows(rows, index, {
      turnIds: [],
      toolCallIds: ["call-in-child"],
    })
    expect([...filter.visibleKeys]).toEqual(["a1"])
  })

  it("只命中无关工具调用时，父行不出现", () => {
    const filter = filterDeveloperRows(rows, index, {
      turnIds: [],
      toolCallIds: ["other-1"],
    })
    expect([...filter.visibleKeys]).toEqual(["a2"])
  })

  it("context 合并行按区间集合判断：只看命中集合，不取 min/max 把空档算作活跃", () => {
    // 一行里合并了三个 context turn，只命中中间那个。
    const contextRow: DeveloperRow = {
      key: "ctx",
      showDivider: false,
      contextTurns: [
        turn({ turn_id: "ctx-1", kind: "context" }),
        turn({ turn_id: "ctx-2", kind: "context" }),
        turn({ turn_id: "ctx-3", kind: "context" }),
      ],
    }
    const contextIndex = buildDeveloperRowIndex({
      rows: [contextRow],
      childTurnsByToolCallId: new Map(),
    })
    // 命中中间一条 → 整行保留（它是直接命中，不是结构保留）。
    const hitMiddle = filterDeveloperRows([contextRow], contextIndex, {
      turnIds: ["ctx-2"],
      toolCallIds: [],
    })
    expect([...hitMiddle.visibleKeys]).toEqual(["ctx"])
    // 完全没有命中 → 行被过滤掉，不会被当成"中间空档"而误命中。
    const hitNone = filterDeveloperRows([contextRow], contextIndex, {
      turnIds: ["ctx-9"],
      toolCallIds: [],
    })
    expect([...hitNone.visibleKeys]).toEqual([])
  })

  it("逐层展开被折叠的祖先 details", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <details id="outer"><summary>outer</summary>
        <details id="inner"><summary>inner</summary>
          <div data-record-id="tool:call:a1:agent-1"></div>
        </details>
      </details>`
    const target = container.querySelector<HTMLElement>("[data-record-id]")
    openAncestorDetails(target)
    expect(container.querySelector<HTMLDetailsElement>("#outer")?.open).toBe(true)
    expect(container.querySelector<HTMLDetailsElement>("#inner")?.open).toBe(true)
  })
})
