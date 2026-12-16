import { expect, it } from "vitest"
import { knowledgeRows, skillRows } from "./ComposerCatalogButtons"

it("区分加载失败和可以正常使用的空列表", () => {
  expect(() => skillRows({ ok: false, skills: [] })).toThrow()
  expect(() => skillRows({ ok: true })).toThrow()
  expect(() => knowledgeRows({ ok: false, items: [] })).toThrow()
  expect(() => knowledgeRows(null)).toThrow()
  expect(skillRows({ ok: true, skills: [] })).toEqual([])
  expect(knowledgeRows({ items: [] })).toEqual([])
  expect(knowledgeRows([])).toEqual([])
})

it("保留原有技能可见范围和去重规则", () => {
  const entry = { id: "me/test", name: "测试", is_owner: true }
  const rows = skillRows({ ok: true, skills: [entry, entry, { id: "someone/private" }] })
  expect(rows.map(row => row.skillId)).toEqual(["me/test"])
})
