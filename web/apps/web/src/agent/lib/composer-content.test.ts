import { describe, expect, it } from "vitest"
import {
  collectKbMentions,
  findLeadingSkillMention,
  serializeEditorContent,
  type EditorJSON,
} from "./composer-content"

const kb = (kbId: number, name: string): EditorJSON => ({ type: "kbMention", attrs: { kbId, name } })
const text = (value: string): EditorJSON => ({ type: "text", text: value })
const doc = (...content: EditorJSON[]): EditorJSON => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
})

describe("kbMention 序列化", () => {
  it("药丸变成「@库名」，库 id 不进正文", () => {
    expect(serializeEditorContent(doc(kb(3, "季度报告库"), text(" Q2 毛利率为什么下降")))).toBe(
      "@季度报告库 Q2 毛利率为什么下降",
    )
  })

  it("没有名字时用 id 兜底，非法 id 直接省略", () => {
    expect(serializeEditorContent(doc(kb(7, "")))).toBe("@知识库 #7")
    expect(serializeEditorContent(doc({ type: "kbMention", attrs: { kbId: 0, name: "" } }))).toBe("")
  })
})

describe("collectKbMentions", () => {
  it("按出现顺序去重收集正文里所有知识库药丸", () => {
    const json = doc(kb(3, "季度报告库"), text(" 和 "), kb(5, "制度库"), text(" 对比 "), kb(3, "季度报告库"))
    expect(collectKbMentions(json)).toEqual([
      { kbId: 3, name: "季度报告库" },
      { kbId: 5, name: "制度库" },
    ])
  })

  it("跳过非法 id，没有药丸时返回空数组", () => {
    expect(collectKbMentions(doc({ type: "kbMention", attrs: { kbId: "3", name: "x" } }))).toEqual([])
    expect(collectKbMentions(doc(text("hi")))).toEqual([])
    expect(collectKbMentions(undefined)).toEqual([])
  })
})

describe("知识库药丸不影响开头技能判定", () => {
  it("「@知识库 /技能 …」仍把技能当作这条消息的技能", () => {
    const json = doc(kb(3, "季度报告库"), text(" "), {
      type: "skillMention",
      attrs: { skillId: "org/analyze", local: true, installed: true },
    })
    expect(findLeadingSkillMention(json)?.skillId).toBe("org/analyze")
  })
})
