import { Editor } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { describe, expect, it } from "vitest"
import { PluginMention } from "../../src/rich-input/extensions/plugin-mention"
import { collectPluginMentions, serializeEditorContent } from "../../src/rich-input/lib/composer-content"
import { copyEditorDocument } from "../../src/rich-input/lib/input-history-document"

describe("plugin selection identity", () => {
  it("keeps opaque identity across editor HTML and input history", () => {
    const ref = { provider: "plugin", plugin: "directory", server: "contacts", id: "private-id", label: "张晓明" }
    const editor = new Editor({ extensions: [StarterKit, PluginMention], content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "pluginMention", attrs: ref }] }] } })
    expect(serializeEditorContent(editor.getJSON())).toBe("@张晓明")
    expect(collectPluginMentions(copyEditorDocument(editor.getJSON()))).toEqual([ref])
    const restored = new Editor({ extensions: [StarterKit, PluginMention], content: editor.getHTML() })
    expect(collectPluginMentions(restored.getJSON())).toEqual([ref])
    restored.destroy(); editor.destroy()
  })
})


it("prepares Home packages once before prefixes and retries preparation failure", async () => {
  const { getPluginSuggestionItems } = await import("../../src/rich-input/lib/plugin-suggestions")
  const { vi } = await import("vitest")
  const order: string[] = []
  const catalog = vi.fn(async () => { order.push("catalog"); return { plugins: [] } })
  const json = vi.fn(async () => { order.push("mentions"); return { items: [], errors: [] } })
  const client = { token: "alice", plugins: { catalog }, json } as unknown as import("@blade-hq/agent-client").BladeClient
  await getPluginSuggestionItems(client, null, "差", ["directory"])
  await getPluginSuggestionItems(client, null, "差旅", ["directory"])
  expect(order).toEqual(["catalog", "mentions", "mentions"])
  catalog.mockRejectedValueOnce(new Error("unavailable"))
  const other = { ...client, token: "bob", plugins: { catalog } } as unknown as typeof client
  expect(await getPluginSuggestionItems(other, null, "张", ["directory"])).toEqual([{ kind: "pluginError", message: "插件条目暂时无法加载，请重新输入 @ 重试" }])
  await getPluginSuggestionItems(other, null, "张", ["directory"])
  expect(catalog).toHaveBeenCalledTimes(3)
})
