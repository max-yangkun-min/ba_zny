import { describe, expect, it } from "vitest"

import {
  scrollWritePreviewToLatest,
  shouldFollowWritePreview,
} from "../src/agent/components/chat/tool-renderers/write-preview-scroll"

describe("写文件内容预览", () => {
  it("流式写入时始终滚动到最新内容", () => {
    const preview = { scrollHeight: 960, scrollTop: 0 }

    scrollWritePreviewToLatest(preview)

    expect(preview.scrollTop).toBe(960)
  })

  it("只在写文件工具流式执行时跟随末尾", () => {
    expect(shouldFollowWritePreview("Write", "pending")).toBe(true)
    expect(shouldFollowWritePreview("Write", "done")).toBe(false)
    expect(shouldFollowWritePreview("Edit", "pending")).toBe(false)
  })
})
