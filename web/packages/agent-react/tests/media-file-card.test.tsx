import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { BladeClient } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import { BladeProvider } from "../src/context"
import { MarkdownContent } from "../src/components/MarkdownContent"
import { collapseMediaTags } from "../src/lib/media-tags"

const SESSION_ID = "2026-0806-0358-4z6nii8m"
const WORKSPACE_ROOT = `/root/智能助手工作空间/${SESSION_ID}`
const FILE = "台湾周边飞机情况.xlsx"

function makeClient(downloadFile = vi.fn(async () => {})): BladeClient {
  return { sessions: { downloadFile } } as unknown as BladeClient
}

function renderMarkdown(
  text: string,
  options: { sessionId?: string; mode?: "streaming" | "static"; client?: BladeClient } = {},
) {
  const client = options.client ?? makeClient()
  render(
    <BladeProvider client={client}>
      <MarkdownContent mode={options.mode} sessionId={options.sessionId}>
        {text}
      </MarkdownContent>
    </BladeProvider>,
  )
}

describe("MEDIA 行折叠", () => {
  it.each([
    `MEDIA:${WORKSPACE_ROOT}/${FILE}`,
    `MEDIA:<${WORKSPACE_ROOT}/${FILE}>`,
    `MEDIA:<${WORKSPACE_ROOT}>/${FILE}`,
  ])("识别模型写出的路径：%s", (line) => {
    const result = collapseMediaTags(line)
    expect(result).toContain(`data-path="${WORKSPACE_ROOT}/${FILE}"`)
    expect(result).toContain(`data-name="${FILE}"`)
    expect(result).not.toContain("MEDIA:")
  })

  it.each([
    `- MEDIA:${WORKSPACE_ROOT}/${FILE}`,
    `**MEDIA:${WORKSPACE_ROOT}/${FILE}**`,
    `MEDIA:${WORKSPACE_ROOT}/${FILE}。`,
    `1. MEDIA:${WORKSPACE_ROOT}/${FILE}`,
    `\`MEDIA:${WORKSPACE_ROOT}/${FILE}\``,
  ])("模型给这行加了装饰也照样识别：%s", (line) => {
    const result = collapseMediaTags(line)
    expect(result).toContain(`data-name="${FILE}"`)
    expect(result).not.toContain("MEDIA:")
  })

  it.each(["draft_", "报表*", "结果`", "v1.2."])(
    "文件名以 %s 结尾时最后一个字符不能被削掉",
    (name) => {
      const result = collapseMediaTags(`MEDIA:${WORKSPACE_ROOT}/${name}`)
      expect(result).toContain(`data-name="${name}"`)
    },
  )

  it("路径含 .. 时不给可用卡片，退化成文件名而不是裸标记", () => {
    const result = collapseMediaTags(`MEDIA:${WORKSPACE_ROOT}/../../etc/passwd`)
    expect(result).not.toContain("MEDIA:")
    expect(result).not.toContain("data-path")
    expect(result).toContain("`passwd`")
  })

  it("尖括号还没闭合时原样留着，等后续 token", () => {
    const line = `MEDIA:<${WORKSPACE_ROOT}/${FILE}`
    expect(collapseMediaTags(line)).toBe(line)
  })

  it("文件名带空格也要识别，不能在空格处截断", () => {
    const result = collapseMediaTags(`MEDIA:${WORKSPACE_ROOT}/季度 报告.xlsx`)
    expect(result).toContain(`data-path="${WORKSPACE_ROOT}/季度 报告.xlsx"`)
    expect(result).toContain('data-name="季度 报告.xlsx"')
    expect(result).not.toContain("MEDIA:")
  })

  it("CRLF 文本里的 \\r 不能被算进路径", () => {
    const result = collapseMediaTags(`说明\r\nMEDIA:${WORKSPACE_ROOT}/${FILE}\r\n结束`)
    expect(result).toContain(`data-path="${WORKSPACE_ROOT}/${FILE}"`)
    expect(result).not.toContain("\\r")
  })

  it("Windows 反斜杠路径取得正确的文件名", () => {
    const result = collapseMediaTags(`MEDIA:C:\\Users\\ai\\工作空间\\${FILE}`)
    expect(result).toContain(`data-name="${FILE}"`)
  })
})

describe("流式增量不产生错误中间态", () => {
  // 逐 token 喂进来的中间态。正则用 $ 匹配行尾，而流式时最后一行随时都是行尾，
  // 不做处理就会依次闪出 `MEDIA:`、半截路径的卡片，再变成正确卡片。
  it.each([
    "MEDIA:",
    "MEDIA:/roo",
    `MEDIA:${WORKSPACE_ROOT.slice(0, 20)}`,
    `MEDIA:${WORKSPACE_ROOT}/台湾周`,
  ])("流式中间态 %s 既不显示裸标记也不显示卡片", (partial) => {
    const text = `Excel 文件已生成并验证成功。\n\n${partial}`
    const result = collapseMediaTags(text, { streaming: true })
    expect(result).not.toContain("MEDIA:")
    expect(result).not.toContain("data-path")
    expect(result).toContain("Excel 文件已生成并验证成功。")
  })

  it("MEDIA 行后面还有内容时不是最后一行，立即折叠", () => {
    const text = `MEDIA:${WORKSPACE_ROOT}/${FILE}\n\n已整理成 Excel 表格。`
    const result = collapseMediaTags(text, { streaming: true })
    expect(result).toContain(`data-path="${WORKSPACE_ROOT}/${FILE}"`)
  })

  it("流式结束后的结果与历史静态加载一致", () => {
    const text = `Excel 文件已生成。\n\nMEDIA:${WORKSPACE_ROOT}/${FILE}`
    // 流式最后一帧（该行仍是最后一行）→ 暂不折叠；转 static 后 → 折叠
    expect(collapseMediaTags(text, { streaming: true })).not.toContain("data-path")
    expect(collapseMediaTags(text, { streaming: false })).toContain(
      `data-path="${WORKSPACE_ROOT}/${FILE}"`,
    )
  })
})

describe("文件卡片渲染与下载", () => {
  it("同一段无尾随换行的文本，从流式切到静态后卡片出现", async () => {
    // 传进来的文本被 trim 过，永远没有尾随换行。要是拿「有没有换行」当判据，
    // 静态消息里的 MEDIA 行就永远不折叠了。
    const text = `Excel 文件已生成。\n\nMEDIA:${WORKSPACE_ROOT}/${FILE}`
    const client = makeClient()
    const { rerender } = render(
      <BladeProvider client={client}>
        <MarkdownContent mode="streaming" sessionId={SESSION_ID}>
          {text}
        </MarkdownContent>
      </BladeProvider>,
    )
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByText(/MEDIA:/)).toBeNull()

    rerender(
      <BladeProvider client={client}>
        <MarkdownContent mode="static" sessionId={SESSION_ID}>
          {text}
        </MarkdownContent>
      </BladeProvider>,
    )
    expect(await screen.findByRole("button", { name: `下载文件：${FILE}` })).toBeTruthy()
  })

  it("sanitize 之后 data-path / data-name 仍然抵达组件", async () => {
    renderMarkdown(`MEDIA:${WORKSPACE_ROOT}/${FILE}`, { sessionId: SESSION_ID })
    // 属性没抵达时 aria-label 里会缺文件名，按钮也会因为路径为空而 disabled
    const button = await screen.findByRole("button", { name: `下载文件：${FILE}` })
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })

  it("点击下载时传给 downloadFile 的会话、路径、文件名都正确", async () => {
    const downloadFile = vi.fn(async () => {})
    renderMarkdown(`MEDIA:${WORKSPACE_ROOT}/${FILE}`, {
      sessionId: SESSION_ID,
      client: makeClient(downloadFile),
    })

    fireEvent.click(await screen.findByRole("button", { name: `下载文件：${FILE}` }))
    await waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith(SESSION_ID, `${WORKSPACE_ROOT}/${FILE}`, FILE),
    )
  })

  it("下载失败时恢复可点击状态并给出反馈", async () => {
    const downloadFile = vi.fn(async () => {
      throw new Error("boom")
    })
    renderMarkdown(`MEDIA:${WORKSPACE_ROOT}/${FILE}`, {
      sessionId: SESSION_ID,
      client: makeClient(downloadFile),
    })

    const button = await screen.findByRole("button", { name: `下载文件：${FILE}` })
    fireEvent.click(button)

    await waitFor(() => expect(screen.getByText("下载失败")).toBeTruthy())
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })

  it("没有 sessionId 时不折叠 MEDIA 行", () => {
    // 用户消息走的就是这条路径：自己在输入框打一行 MEDIA: 不该变成平台产物卡片
    const text = `MEDIA:${WORKSPACE_ROOT}/${FILE}`
    expect(collapseMediaTags(text, undefined)).toContain("data-path")
    renderMarkdown(text, {})
    expect(screen.queryByRole("button")).toBeNull()
  })
})
