import { describe, expect, it } from "vitest"

import { resolveModelDropdownLayout } from "../src/agent/components/model/model-selector-layout"

describe("模型选择器布局", () => {
  it("向上展开时收缩候选列表，为筛选框保留视口空间", () => {
    expect(
      resolveModelDropdownLayout({ top: 260, bottom: 288 }, 500, "top"),
    ).toEqual({
      placement: "top",
      listMaxHeight: 195,
    })
  })

  it("首选方向无法显示筛选框时改用空间更大的方向", () => {
    expect(
      resolveModelDropdownLayout({ top: 72, bottom: 100 }, 500, "top"),
    ).toEqual({
      placement: "bottom",
      listMaxHeight: 220,
    })
  })

  it("空间充足时保持完整候选列表高度", () => {
    expect(
      resolveModelDropdownLayout({ top: 400, bottom: 428 }, 800, "top"),
    ).toEqual({
      placement: "top",
      listMaxHeight: 220,
    })
  })
})
