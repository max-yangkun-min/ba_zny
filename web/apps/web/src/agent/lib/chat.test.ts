import { describe, expect, it } from "vitest"
import * as client from "@blade-hq/agent-client"
import * as clientInternal from "@blade-hq/agent-client/internal"
import * as chat from "./chat"
import type { ChatMessage, MessageContent } from "../schemas/message"

// 同一组样本同时经过 Web 门面与 SDK 入口，防止再次引入分叉实现。
const implementations = [
  { name: "Web", helpers: chat },
  { name: "SDK", helpers: { ...client, ...clientInternal } },
]

for (const { name, helpers } of implementations) {
  describe(`${name} pure message helpers`, () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } } as const
    const file = { type: "file", name: "report.txt", data: "AA==" } as const
    const parts: MessageContent = [
      { type: "text", text: " first " }, image,
      { type: "text", text: "second" }, file,
    ]

    it("normalizes without cloning and keeps text / image / file order", () => {
      expect(helpers.normalizeMessageContent(null)).toBe("")
      expect(helpers.normalizeMessageContent(12)).toBe("12")
      expect(helpers.normalizeMessageContent(parts)).toBe(parts)
      expect(helpers.getTextContent(parts)).toBe(" first second")
      expect(helpers.contentPreview(parts, 5)).toBe("first…")
      expect(helpers.getImageParts(parts)).toEqual([image])
      expect(helpers.getImageParts(parts)[0]).toBe(image)
      expect(helpers.getFileParts(parts)).toEqual([file])
      expect(helpers.getFileParts(parts)[0]).toBe(file)
      expect(helpers.getImageParts("plain")).toEqual([])
      expect(helpers.getFileParts("plain")).toEqual([])
    })

    it("preserves uploaded paths, empty attachments and text truncation", () => {
      expect(helpers.buildMessageContent("  plain  ", [])).toBe("  plain  ")
      expect(helpers.buildMessageContent("  body  ", [
        { kind: "file", name: "old.txt", uploadedPath: "/workspace/new.txt", textContent: "ignored" },
        { kind: "file", name: "inline.txt", textContent: "line1\nline2" },
        { kind: "file", name: "empty.txt", textContent: "" },
      ])).toBe("  body  \n\n[附件: new.txt] 已上传到工作区路径: /workspace/new.txt\n\n[附件: inline.txt]\nline1\nline2\n\n[附件: empty.txt]")
      expect(helpers.buildMessageContent("  ", [
        { kind: "file", name: "long.txt", textContent: "x".repeat(100_001) },
      ])).toBe(`[附件: long.txt]\n${"x".repeat(100_000)}\n\n[内容已截断，原始共 100001 字符]`)
    })

    it("extracts attachment and context parts without matching inline context text", () => {
      expect(helpers.extractTextAttachments([
        { type: "text", text: "hello [附件: a.txt] 已上传到工作区路径: /workspace/a.txt\n" },
        image,
        { type: "text", text: "[上下文: page]\ncontext\nbody" },
        { type: "text", text: "body mentions [上下文: literal]" },
        { type: "text", text: "[附件: b.txt]" },
      ])).toEqual({
        cleanText: "hello \n\nbody mentions [上下文: literal]",
        attachments: [{ name: "a.txt", uploadedPath: "/workspace/a.txt" }, { name: "b.txt", uploadedPath: undefined }],
        contexts: [{ label: "page", content: "context\nbody" }],
      })
      expect(helpers.extractTextAttachments("[附件: a.txt] tail")).toEqual({
        cleanText: " tail", attachments: [{ name: "a.txt", uploadedPath: undefined }], contexts: [],
      })
    })

    it("groups leading child loops and interleaved child messages in original order", () => {
      const message = (id: string, loop_name?: string): ChatMessage => ({ entry_id: id, role: "assistant", content: id, loop_name })
      const messages = [message("a", "child-a"), message("r1"), message("b", "child-b"), message("c", "child-c"), message("b2", "child-b"), message("r2", "root")]
      expect(helpers.groupMessagesByLoop(messages)).toEqual([
        { root: null, childLoops: [{ loopName: "child-a", messages: [messages[0]] }] },
        { root: messages[1], childLoops: [{ loopName: "child-b", messages: [messages[2], messages[4]] }, { loopName: "child-c", messages: [messages[3]] }] },
        { root: messages[5], childLoops: [] },
      ])
      expect(helpers.groupMessagesByLoop(messages)[1].root).toBe(messages[1])
      expect(helpers.groupMessagesByLoop([])).toEqual([])
    })
  })
}

it("Web exports the same helper functions as SDK, not wrappers or copies", () => {
  for (const name of ["normalizeMessageContent", "buildMessageContent", "extractTextAttachments"] as const) {
    expect(chat[name]).toBe(clientInternal[name])
  }
  for (const name of ["getTextContent", "contentPreview", "getImageParts", "getFileParts", "groupMessagesByLoop"] as const) {
    expect(chat[name]).toBe(client[name])
  }
})
