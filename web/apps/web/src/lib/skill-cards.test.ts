import { describe, expect, it } from "vitest"
import { mergeSkillCards } from "@/lib/skill-cards"

describe("mergeSkillCards", () => {
  it("hub 在前展示，本地补在后面", () => {
    const cards = mergeSkillCards(
      [{ id: "legal/contract-review", display_name: "合同审查", description: "逐条核对", org_display_name: "法务部" }],
      [{ skill_id: "coverage-scan", display_name: "覆盖面自查", description: "" }],
    )

    expect(cards.map((card) => card.id)).toEqual(["legal/contract-review", "coverage-scan"])
    expect(cards[0]).toMatchObject({ name: "合同审查", source: "法务部", local: false })
    expect(cards[1]).toMatchObject({ name: "覆盖面自查", source: "本地", local: true })
  })

  it("同 id 时本地语义生效但保留 hub 的名称来源——两个入口不能对同一技能生成不同指令", () => {
    const cards = mergeSkillCards(
      [{ id: "legal/contract-review", display_name: "合同审查", org_display_name: "法务部" }],
      [{ skill_id: "legal/contract-review", display_name: "本地同名", description: "" }],
    )

    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ name: "合同审查", source: "法务部", local: true })
  })

  it("老版本 bh 条目没有 id 时退回用 name，不丢卡", () => {
    const cards = mergeSkillCards([{ name: "resume-screen", description: "初筛" }], [])

    expect(cards[0]).toMatchObject({ id: "resume-screen", name: "resume-screen" })
  })

  it("来源徽章：org → id 斜杠前缀 → 能力中心", () => {
    const cards = mergeSkillCards(
      [
        { id: "hr/resume-screen" },
        { id: "plain-skill" },
      ],
      [],
    )

    expect(cards[0].source).toBe("hr")
    expect(cards[1].source).toBe("能力中心")
  })
})
