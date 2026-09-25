// @vitest-environment jsdom
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { describe, expect, it } from "vitest"
import { collectKbMentions, serializeEditorContent } from "../../src/rich-input/lib/composer-content"
import { FileMention } from "../../src/rich-input/extensions/file-mention"
import { KbMention } from "../../src/rich-input/extensions/kb-mention"

function createEditor() {
  return new Editor({
    extensions: [
      StarterKit,
      FileMention.configure({ suggestion: { char: "@", items: () => [] } }),
      KbMention,
    ],
    content: "",
  })
}

describe("KbMention 扩展", () => {
  it("插入的药丸能序列化成「@库名」并被 collectKbMentions 收集", () => {
    const editor = createEditor()
    editor.commands.insertContent([
      { type: "kbMention", attrs: { kbId: 3, name: "季度报告库" } },
      { type: "text", text: " Q2 毛利率为什么下降" },
    ])
    const json = editor.getJSON()
    expect(serializeEditorContent(json)).toBe("@季度报告库 Q2 毛利率为什么下降")
    expect(collectKbMentions(json)).toEqual([{ kbId: 3, name: "季度报告库" }])
    // getText 走 renderText：首页受控输入框靠它和 draft 对账，药丸和序列化结果必须一致。
    expect(editor.getText()).toBe("@季度报告库 Q2 毛利率为什么下降")
    editor.destroy()
  })

  it("渲染的 HTML 带上 data-kb-id / data-name，能重新解析回节点", () => {
    const editor = createEditor()
    editor.commands.insertContent([{ type: "kbMention", attrs: { kbId: 5, name: "制度库" } }])
    const html = editor.getHTML()
    expect(html).toContain('class="kb-mention-pill"')
    expect(html).toContain('data-kb-id="5"')
    expect(html).toContain('data-name="制度库"')
    editor.commands.setContent(html)
    expect(collectKbMentions(editor.getJSON())).toEqual([{ kbId: 5, name: "制度库" }])
    editor.destroy()
  })

  it("不额外注册 @ 补全插件——@ 由文件补全菜单统一负责", () => {
    const editor = createEditor()
    const kbPlugins = editor.state.plugins.filter((plugin) =>
      String((plugin as { key?: string }).key ?? "").includes("kbMention"),
    )
    expect(kbPlugins).toHaveLength(0)
    editor.destroy()
  })
})
