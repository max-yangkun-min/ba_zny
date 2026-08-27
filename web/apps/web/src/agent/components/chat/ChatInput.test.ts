import { describe, expect, it } from "vitest"
import {
  buildAppendPayload,
  isSubmittedComposerStillCurrent,
  mergeSubmittedAttachmentUpdates,
  type ComposerAttachment,
} from "./ChatInput"

describe("buildAppendPayload", () => {
  it("includes an uploaded image in a steer message", () => {
    const attachments: ComposerAttachment[] = [
      {
        id: "image-1",
        kind: "file",
        name: "chart.png",
        size: 128,
        mimeType: "image/png",
        status: "uploaded",
        uploadedPath: "uploads/chart.png",
      },
    ]

    expect(buildAppendPayload("请看这张图", attachments)).toBe(
      "请看这张图\n\n[附件: chart.png] 已上传到工作区路径: uploads/chart.png",
    )
  })
})

describe("isSubmittedComposerStillCurrent", () => {
  const editorJson = { type: "doc", content: [{ type: "paragraph" }] }

  it("allows clearing the unchanged submitted composer", () => {
    expect(
      isSubmittedComposerStillCurrent(
        "session-1",
        "session-1",
        editorJson,
        editorJson,
        ["image-1"],
        ["image-1"],
      ),
    ).toBe(true)
  })

  it("preserves newer text, attachments, and another session's draft", () => {
    expect(
      isSubmittedComposerStillCurrent(
        "session-1",
        "session-1",
        editorJson,
        { ...editorJson, content: [{ type: "paragraph", text: "new" }] },
        ["image-1"],
        ["image-1"],
      ),
    ).toBe(false)
    expect(
      isSubmittedComposerStillCurrent(
        "session-1",
        "session-1",
        editorJson,
        editorJson,
        ["image-1"],
        ["image-1", "image-2"],
      ),
    ).toBe(false)
    expect(
      isSubmittedComposerStillCurrent(
        "session-1",
        "session-2",
        editorJson,
        editorJson,
        ["image-1"],
        ["image-1"],
      ),
    ).toBe(false)
  })
})

describe("mergeSubmittedAttachmentUpdates", () => {
  it("updates submitted attachments without replacing newer ones", () => {
    const submitted: ComposerAttachment = {
      id: "image-1",
      kind: "file",
      name: "chart.png",
      size: 128,
      mimeType: "image/png",
      status: "pending",
    }
    const newer: ComposerAttachment = {
      id: "image-2",
      kind: "file",
      name: "new.png",
      size: 64,
      mimeType: "image/png",
      status: "pending",
    }
    const uploaded: ComposerAttachment = {
      ...submitted,
      status: "uploaded",
      uploadedPath: "uploads/chart.png",
    }

    expect(
      mergeSubmittedAttachmentUpdates([submitted, newer], [uploaded], [submitted.id]),
    ).toEqual([uploaded, newer])
    expect(mergeSubmittedAttachmentUpdates([newer], [uploaded], [submitted.id])).toEqual([
      newer,
    ])
  })
})
