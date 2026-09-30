import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import type { BladeClient } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { TopicAssetMention } from "../../src/rich-input/extensions/topic-asset-mention"
import { buildEditorDocumentWithMentions, collectTopicAssetMentions, retainTopicAssetMentions, serializeEditorContent } from "../../src/rich-input/lib/composer-content"
import { getTopicAssetSuggestionItems, queueTopicAssetReference } from "../../src/rich-input/lib/topic-asset-suggestions"
import { composerChannels } from "../../src/chat/runtime/composer-channels"
import { UserMessageBubble } from "../../src/chat/UserMessageBubble"
import { ChatTestProviders } from "../chat/test-harness"

const reference = { topic_id: "topic-one", path: "报告/季度计划.md" }

describe("explicit topic asset references", () => {
  it("keeps identities out of user text, deduplicates, restores pills, and clears with the message", () => {
    const editor = new Editor({ extensions: [StarterKit, TopicAssetMention], content: "" })
    editor.commands.insertContent([{ type: "topicAssetMention", attrs: reference }, { type: "text", text: " 请总结" }, { type: "topicAssetMention", attrs: reference }])
    expect(collectTopicAssetMentions(editor.getJSON())).toEqual([reference])
    expect(serializeEditorContent(editor.getJSON())).toBe("@报告/季度计划.md 请总结@报告/季度计划.md")
    expect(editor.getHTML()).toContain('data-topic-id="topic-one"')
    editor.commands.setContent(editor.getHTML())
    expect(collectTopicAssetMentions(editor.getJSON())).toEqual([reference])
    const text = serializeEditorContent(editor.getJSON())
    editor.commands.clearContent()
    expect(collectTopicAssetMentions(editor.getJSON())).toEqual([])
    editor.commands.setContent(buildEditorDocumentWithMentions(text, [], [reference]))
    expect(collectTopicAssetMentions(editor.getJSON())).toEqual([reference])
    editor.destroy()
  })

  it("removes previous-topic pills without changing text or other references", () => {
    const doc = buildEditorDocumentWithMentions("@报告/季度计划.md 文字", [], [reference])
    expect(collectTopicAssetMentions(retainTopicAssetMentions(doc, "another-topic"))).toEqual([])
    expect(serializeEditorContent(retainTopicAssetMentions(doc, null))).toBe(" 文字")
    expect(collectTopicAssetMentions(retainTopicAssetMentions(doc, reference.topic_id))).toEqual([reference])
  })

  it("queries only the selected topic, searches paths, and surfaces failures", async () => {
    const listAssets = vi.fn(async () => ({ items: [{ path: "报告/a.md", is_dir: false }, { path: "报告", is_dir: true }, { path: "b.txt", is_dir: false }] }))
    const client = { chatGroups: { listAssets } } as unknown as BladeClient
    expect(await getTopicAssetSuggestionItems(client, null, "")).toEqual([])
    expect(listAssets).not.toHaveBeenCalled()
    expect(await getTopicAssetSuggestionItems(client, "topic-one", "报告/")).toEqual([{ kind: "topicAsset", topic_id: "topic-one", path: "报告/a.md", name: "报告/a.md" }])
    expect(listAssets).toHaveBeenCalledWith("topic-one")
    listAssets.mockRejectedValueOnce(new Error("503"))
    expect(await getTopicAssetSuggestionItems(client, "topic-one", "")).toMatchObject([{ kind: "topicAssetError" }])
  })

  it("queues preview insertion before navigation, consumes once, and resets on identity changes", () => {
    composerChannels.reset()
    queueTopicAssetReference("s1", reference)
    queueTopicAssetReference("s1", reference)
    expect(composerChannels.consumeTopicAssetReferences("s2")).toEqual([])
    expect(composerChannels.consumeTopicAssetReferences("s1")).toEqual([reference])
    expect(composerChannels.consumeTopicAssetReferences("s1")).toEqual([])
    queueTopicAssetReference("s1", reference)
    composerChannels.reset()
    expect(composerChannels.consumeTopicAssetReferences("s1")).toEqual([])
  })

  it("renders the same display identity on an ordinary historical user message", () => {
    const html = renderToStaticMarkup(<ChatTestProviders><UserMessageBubble message={{ role: "user", content: "请总结", topic_asset_refs: [reference] }} /></ChatTestProviders>)
    expect(html).toContain("引用的主题资产")
    expect(html).toContain("主题资产 · ")
    expect(html).toContain("报告/季度计划.md")
  })
})
