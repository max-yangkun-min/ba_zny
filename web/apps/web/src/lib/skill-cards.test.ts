import { describe, expect, it } from "vitest"
import { storeSkillCards } from "@/lib/skill-cards"

describe("storeSkillCards", () => {
  it("已安装排前（组内保持商店顺序），is_installed 缺省是未知态不是未安装", () => {
    const cards = storeSkillCards([
      { id: "a/one", display_name: "一", is_installed: false },
      { id: "b/two", display_name: "二", is_installed: true },
      { id: "c/three", display_name: "三" },
      { id: "d/four", display_name: "四", is_installed: true },
    ])

    expect(cards.map((card) => card.id)).toEqual(["b/two", "d/four", "a/one", "c/three"])
    expect(cards[0].installed).toBe(true)
    expect(cards[2].installed).toBe(false)
    // 匿名降级/统计抖动时上游给不出状态——是"未知"，不能冒充"未安装"去引导重复安装。
    expect(cards[3].installed).toBeNull()
  })

  it("preinstalled 是预置标记不是安装状态：卸载过的预置技能必须显示未安装", () => {
    const cards = storeSkillCards([
      { id: "p/preset", display_name: "被卸载的预置", is_installed: false, preinstalled: true },
      { id: "q/starred-preset", display_name: "在装的预置", is_installed: true, preinstalled: true },
      { id: "r/unknown-preset", display_name: "状态未知的预置", preinstalled: true },
    ])

    expect(cards.find((c) => c.id === "p/preset")!.installed).toBe(false)
    expect(cards.find((c) => c.id === "q/starred-preset")!.installed).toBe(true)
    expect(cards.find((c) => c.id === "r/unknown-preset")!.installed).toBeNull()
  })

  it("名称与来源逐级回落，缺 id 用 name，按 id 去重", () => {
    const cards = storeSkillCards([
      { id: "legal/review", display_name: "合同审查", org_display_name: "法务部" },
      { id: "legal/review", display_name: "重复" },
      { name: "resume-screen", description: "初筛" },
      { id: "plain-skill" },
    ])

    expect(cards.map((card) => card.id)).toEqual(["legal/review", "resume-screen", "plain-skill"])
    expect(cards[0]).toMatchObject({ name: "合同审查", source: "法务部" })
    expect(cards[1]).toMatchObject({ name: "resume-screen", source: "能力中心" })
    expect(cards[2].source).toBe("能力中心")
  })
})
