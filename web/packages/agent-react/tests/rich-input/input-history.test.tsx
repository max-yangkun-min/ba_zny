import type { BladeClient } from "@blade-hq/agent-client"
import { resetInputCaches } from "../../src/chat/runtime/input-cache-reset"
import { act, renderHook } from "@testing-library/react"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { beforeEach, describe, expect, it } from "vitest"
import { KbMention } from "../../src/rich-input/extensions/kb-mention"
import { TopicAssetMention } from "../../src/rich-input/extensions/topic-asset-mention"
import { collectKbMentions, collectTopicAssetMentions, retainTopicAssetMentions, serializeEditorContent, type EditorJSON } from "../../src/rich-input/lib/composer-content"
import { copyEditorDocument } from "../../src/rich-input/lib/input-history-document"
import { useInputHistory } from "../../src/rich-input/use-input-history"

const kb = (kbId: number, name: string): EditorJSON => ({ type: "kbMention", attrs: { kbId, name } })
const ref = { topic_id: "g1", path: "报告.md" }
const doc: EditorJSON = { type: "doc", content: [
  { type: "paragraph", content: [kb(1, "同名"), kb(2, "同名"), kb(3, "同"), kb(1, "同名"), { type: "text", text: " @同名 手打" }] },
  { type: "paragraph", content: [{ type: "topicAssetMention", attrs: ref }, { type: "hardBreak" }, { type: "text", text: "第二行" }] },
] }
const payload = (document: EditorJSON) => ({ text: serializeEditorContent(document), kbIds: collectKbMentions(document).map((item) => item.kbId), topicAssetRefs: collectTopicAssetMentions(document) })
beforeEach(() => window.sessionStorage.clear())

describe("document input history shared by HomeInput and ChatInput", () => {
  it("round trips identical names, prefixes, repeated pills, multiline and mixed references through storage and setContent", () => {
    const editor = new Editor({ extensions: [StarterKit, KbMention, TopicAssetMention], content: doc })
    const original: EditorJSON = editor.getJSON()
    const first = renderHook(() => useInputHistory("roundtrip"))
    act(() => first.result.current.addEntry(original))
    original.content![0].content![0].attrs!.kbId = 999
    first.unmount()
    const history = renderHook(() => useInputHistory("roundtrip"))
    let entry: ReturnType<typeof history.result.current.navigateUp> = null
    act(() => { entry = history.result.current.navigateUp() })
    editor.commands.setContent(entry!.document)
    expect(payload(editor.getJSON())).toEqual(payload(doc))
    expect(editor.getJSON().content![0].content!.filter((node) => node.type === "kbMention")).toHaveLength(4)
    entry!.document.content![0].content![0].attrs!.kbId = 888
    expect(history.result.current.currentEntry.document.content![0].content![0].attrs!.kbId).toBe(1)
    editor.destroy()
  })
  it("restores the unsent editor draft and never grants identities to typed @text", () => {
    const { result } = renderHook(() => useInputHistory("draft"))
    const typed: EditorJSON = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@同名 @报告.md" }] }] }
    act(() => result.current.addEntry(doc))
    act(() => result.current.navigateUp(typed))
    let restored: ReturnType<typeof result.current.navigateDown> = null
    act(() => { restored = result.current.navigateDown() })
    expect(restored!.document).toEqual(typed)
    expect(payload(restored!.document)).toMatchObject({ kbIds: [], topicAssetRefs: [] })
  })
  it.each([JSON.stringify(["old", { text: "@同名", kbMentions: [{ kbId: 1, name: "同名" }] }]), "invalid JSON", JSON.stringify([{ version: 2, document: { type: "unknown" } }])])("expires old and invalid formats: %s", (raw) => {
    window.sessionStorage.setItem("input-history:invalid", raw)
    const { result } = renderHook(() => useInputHistory("invalid"))
    expect(result.current.navigateUp()).toBeNull()
  })
  it("keeps 50 entries and resets navigation when the session changes", () => {
    const { result, rerender } = renderHook(({ id }) => useInputHistory(id), { initialProps: { id: "one" } })
    act(() => { for (let i = 0; i < 55; i++) result.current.addEntry(doc) })
    expect(JSON.parse(window.sessionStorage.getItem("input-history:one")!)).toHaveLength(50)
    act(() => result.current.navigateUp())
    rerender({ id: "two" })
    expect(result.current.isNavigating).toBe(false)
    expect(result.current.navigateUp()).toBeNull()
  })
  it("drops old-topic assets on recall while retaining KB identity and typed text", () => {
    const restored = retainTopicAssetMentions(copyEditorDocument(doc)!, "g2")
    expect(collectTopicAssetMentions(restored)).toEqual([])
    expect(collectKbMentions(restored)).toEqual(collectKbMentions(doc))
    expect(serializeEditorContent(restored)).toContain("@同名 手打")
  })
  it("copies only supported attrs and rejects invalid identities or structural nodes", () => {
    const copied = copyEditorDocument({ type: "doc", content: [{ type: "paragraph", attrs: { injected: true }, content: [{ ...kb(1, "a"), attrs: { kbId: 1, name: "a", injected: { mutable: true } } }] }] })!
    expect(copied.content![0].attrs).toBeUndefined()
    expect(copied.content![0].content![0].attrs).toEqual({ kbId: 1, name: "a" })
    expect(copyEditorDocument({ type: "doc", content: [{ type: "paragraph", content: [kb(Number.NaN, "a")] }] })).toBeNull()
    expect(copyEditorDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: "bad" }] }] })).toBeNull()
  })
  it("preserves file metadata, skill availability and simple text marks", () => {
    const document: EditorJSON = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "fileMention", attrs: { path: "/root/报告.pdf", name: "报告.pdf" } },
      { type: "skillMention", attrs: { skillId: "report", displayName: "报告", local: false, installed: false } },
      { type: "text", text: "正文", marks: [{ type: "bold" }, { type: "italic" }] },
    ] }] }
    expect(copyEditorDocument(document)).toEqual(document)
  })

})


describe("identity reset isolation", () => {
  const client = {} as BladeClient

  it("clears histories even when inputs are unmounted without clearing unrelated storage", () => {
    const first = renderHook(() => useInputHistory("home", client))
    act(() => first.result.current.addEntry(doc))
    first.unmount()
    window.sessionStorage.setItem("input-history:other", "[]")
    window.sessionStorage.setItem("unrelated", "keep")
    act(() => resetInputCaches(client))
    expect(window.sessionStorage.getItem("input-history:home")).toBeNull()
    expect(window.sessionStorage.getItem("input-history:other")).toBeNull()
    expect(window.sessionStorage.getItem("unrelated")).toBe("keep")
    const next = renderHook(() => useInputHistory("home", client))
    expect(next.result.current.navigateUp()).toBeNull()
    next.unmount()
  })

  it("resets mounted draft and cursor and rejects callbacks from the previous identity", () => {
    const history = renderHook(() => useInputHistory("home", client))
    act(() => history.result.current.addEntry(doc))
    act(() => history.result.current.navigateUp(doc))
    const old = history.result.current
    act(() => resetInputCaches(client))
    expect(history.result.current.isNavigating).toBe(false)
    expect(serializeEditorContent(history.result.current.currentEntry.document)).toBe("")
    act(() => old.addEntry(doc))
    expect(window.sessionStorage.getItem("input-history:home")).toBeNull()
    expect(old.navigateUp()).toBeNull()
    expect(old.navigateDown()).toBeNull()
    act(() => history.result.current.addEntry(doc))
    let restored: ReturnType<typeof history.result.current.navigateUp> = null
    act(() => { restored = history.result.current.navigateUp() })
    expect(payload(restored!.document)).toEqual(payload(doc))
    history.unmount()
  })

  it("keeps reset subscriptions scoped to the current client", () => {
    const nextClient = {} as BladeClient
    const history = renderHook(({ current }) => useInputHistory("home", current), {
      initialProps: { current: client },
    })
    act(() => history.result.current.addEntry(doc))
    act(() => resetInputCaches(client))
    history.rerender({ current: nextClient })
    act(() => history.result.current.addEntry(doc))
    act(() => resetInputCaches(nextClient))
    expect(history.result.current.navigateUp()).toBeNull()
    history.unmount()
  })
})
