/**
 * 协同文件按扩展名分发到哪个 previewer。
 *
 * 这层的意义是：认不出来的格式给下载，而不是硬塞进某个 previewer 渲染出一屏乱码；
 * 以及 html 必须落在"取回文本再渲染"那条路上——把 URL 直接交给 iframe 的那条带
 * `allow-same-origin`，协同文件可能来自任何成员或智能体，不能同源。
 */
import { describe, expect, it } from "vitest"

import { previewKindOf } from "./RoomFilePreview"

describe("previewKindOf", () => {
  it.each([
    ["截图.png", "image"],
    ["photo.JPEG", "image"],
    ["图标.svg", "image"],
    ["报告.pdf", "pdf"],
    ["报销单.xlsx", "excel"],
    ["合同.docx", "docx"],
    ["方案.pptx", "ppt"],
    ["数据.csv", "csv"],
    ["演示.mp4", "video"],
    ["录音.m4a", "audio"],
    ["库.sqlite", "sqlite"],
    ["说明.md", "markdown"],
    ["今日要闻.html", "html"],
    ["脚本.py", "text"],
    ["配置.yaml", "text"],
  ])("%s → %s", (name, kind) => {
    expect(previewKindOf(name)).toBe(kind)
  })

  it("认不出的格式给下载，不硬渲染", () => {
    expect(previewKindOf("archive.zip")).toBe("download")
    expect(previewKindOf("没有扩展名")).toBe("download")
  })

  it("html 走取回文本那条路", () => {
    // 回归：曾经把文件 URL 当成 HtmlPreview 的 content 传进去，界面上直接显示出
    // 那串地址。html 必须先取回文本，再用 srcDoc（不带 allow-same-origin）渲染。
    expect(previewKindOf("今日要闻.html")).toBe("html")
    expect(previewKindOf("page.htm")).toBe("html")
  })
})
