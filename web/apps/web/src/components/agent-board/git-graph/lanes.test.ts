import { describe, expect, it } from "vitest"
import { layoutGraphRows } from "./lanes"

describe("layoutGraphRows", () => {
  it("直线历史全部落在 0 号泳道", () => {
    const { rows, maxLanes } = layoutGraphRows([
      { sha: "c3", parents: ["c2"] },
      { sha: "c2", parents: ["c1"] },
      { sha: "c1", parents: [] },
    ])
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0])
    expect(rows[0].hasIncoming).toBe(false)
    expect(rows[0].hasParent).toBe(true)
    expect(rows[2].hasParent).toBe(false)
    expect(maxLanes).toBe(1)
  })

  it("merge 分出第二条泳道并在分叉点收回", () => {
    const { rows, maxLanes } = layoutGraphRows([
      { sha: "m", parents: ["b", "f"] },
      { sha: "f", parents: ["a"] },
      { sha: "b", parents: ["a"] },
      { sha: "a", parents: [] },
    ])
    const [m, f, b, a] = rows
    expect(m.lane).toBe(0)
    expect(m.forkTo).toEqual([1])
    expect(m.passLanesBottom).toEqual([])
    expect(f.lane).toBe(1)
    expect(f.passLanesTop).toEqual([0])
    expect(b.lane).toBe(0)
    expect(b.passLanesTop).toEqual([1])
    expect(a.lane).toBe(0)
    expect(a.mergeFrom).toEqual([1])
    expect(a.hasParent).toBe(false)
    expect(maxLanes).toBe(2)
  })

  it("分页续算与一次性计算结果一致", () => {
    const commits = [
      { sha: "m", parents: ["b", "f"] },
      { sha: "f", parents: ["a"] },
      { sha: "b", parents: ["a"] },
      { sha: "a", parents: [] },
    ]
    const whole = layoutGraphRows(commits)
    const page1 = layoutGraphRows(commits.slice(0, 2))
    const page2 = layoutGraphRows(commits.slice(2), page1.state)
    expect([...page1.rows, ...page2.rows]).toEqual(whole.rows)
    expect(page2.state.lanes).toEqual(whole.state.lanes)
  })
})
