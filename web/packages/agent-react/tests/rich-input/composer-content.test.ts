import { describe, expect, it } from "vitest"
import {
  buildEditorDocumentWithKbMentions,
  collectKbMentions,
  findLeadingSkillMention,
  serializeEditorContent,
  type EditorJSON,
} from "../../src/rich-input/lib/composer-content"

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

describe("buildEditorDocumentWithKbMentions（输入历史召回时复原 kbMention 节点）", () => {
  it("按文字里「@库名」出现的位置换回真的 kbMention 节点", () => {
    const json = buildEditorDocumentWithKbMentions("@季度报告库 Q2 毛利率为什么下降", [
      { kbId: 3, name: "季度报告库" },
    ])
    // 换回来之后应该能被 collectKbMentions 重新找到，跟原始编辑内容效果一致。
    expect(collectKbMentions(json)).toEqual([{ kbId: 3, name: "季度报告库" }])
    expect(serializeEditorContent(json)).toBe("@季度报告库 Q2 毛利率为什么下降")
  })

  it("多个不同知识库、句中位置也能各自换回", () => {
    const json = buildEditorDocumentWithKbMentions("综合 @季度报告库 和 @制度库 来看", [
      { kbId: 3, name: "季度报告库" },
      { kbId: 5, name: "制度库" },
    ])
    expect(collectKbMentions(json)).toEqual([
      { kbId: 3, name: "季度报告库" },
      { kbId: 5, name: "制度库" },
    ])
  })

  it("没有 kbMentions 时就是纯文本，跟旧的 buildPlainTextDocument 行为一致", () => {
    const json = buildEditorDocumentWithKbMentions("第一行\n第二行", [])
    expect(collectKbMentions(json)).toEqual([])
    expect(serializeEditorContent(json)).toBe("第一行\n第二行")
  })

  it("文字里找不到对应的「@库名」时，原样留成纯文本，不强行拼接", () => {
    // 比如知识库后来改了名字——找不到就不装作能恢复，保持旧的（退化）行为，
    // 不比恢复失败前更糟。
    const json = buildEditorDocumentWithKbMentions("@已改名的库 说明一下", [
      { kbId: 3, name: "旧名字" },
    ])
    expect(collectKbMentions(json)).toEqual([])
    expect(serializeEditorContent(json)).toBe("@已改名的库 说明一下")
  })

  it("跨多行文本，每行独立匹配", () => {
    const json = buildEditorDocumentWithKbMentions("第一行 @季度报告库\n第二行普通文字", [
      { kbId: 3, name: "季度报告库" },
    ])
    expect(collectKbMentions(json)).toEqual([{ kbId: 3, name: "季度报告库" }])
    expect(serializeEditorContent(json)).toBe("第一行 @季度报告库\n第二行普通文字")
  })
})
