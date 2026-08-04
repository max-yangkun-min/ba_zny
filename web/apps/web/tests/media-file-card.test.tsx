import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  MarkdownContent,
  collapseMediaTags,
} from "../src/agent/components/markdown/MarkdownContent"

const SESSION_ID = "session-1"
const WORKSPACE_ROOT = `/root/智能助手工作空间/${SESSION_ID}`

describe("MEDIA 文件卡片", () => {
  it.each([
    `MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf`,
    `MEDIA:<${WORKSPACE_ROOT}/输出/分析报告.pdf>`,
    `MEDIA:<${WORKSPACE_ROOT}>/输出/分析报告.pdf`,
    `MEDIA:<${WORKSPACE_ROOT.slice(1)}>/输出/分析报告.pdf`,
  ])("解析模型输出的文件路径：%s", (mediaLine) => {
    const result = collapseMediaTags(mediaLine, SESSION_ID)

    expect(result).toContain(
      'data-rel-path="%E8%BE%93%E5%87%BA%2F%E5%88%86%E6%9E%90%E6%8A%A5%E5%91%8A.pdf"',
    )
    expect(result).toContain('data-name="分析报告.pdf"')
  })

  it.each([
    `- MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf`,
    `**MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf**`,
    `MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf。`,
    `1. MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf`,
  ])("模型给这一行加了装饰也照样识别：%s", (mediaLine) => {
    const result = collapseMediaTags(mediaLine, SESSION_ID)

    expect(result).toContain('data-name="分析报告.pdf"')
    expect(result).not.toContain("MEDIA:")
  })

  it.each(["draft_", "报表*", "结果`", "v1.2."])(
    "文件名本身以装饰字符结尾时不被削掉：%s",
    (name) => {
      const result = collapseMediaTags(`MEDIA:${WORKSPACE_ROOT}/${name}`, SESSION_ID)

      expect(result).toContain(`data-name="${name}"`)
    },
  )

  it("成对包裹才剥离：**MEDIA:...** 去掉两侧星号", () => {
    const result = collapseMediaTags(
      `**MEDIA:${WORKSPACE_ROOT}/报表*.pdf**`,
      SESSION_ID,
    )

    expect(result).toContain('data-name="报表*.pdf"')
  })

  it("路径不属于本会话时退化成文件名，不裸露 MEDIA 标记", () => {
    const mediaLine = "MEDIA:/root/智能助手工作空间/别的会话/输出/分析报告.pdf"

    expect(collapseMediaTags(mediaLine, SESSION_ID)).toBe("`分析报告.pdf`")
  })

  it("流式输出中的未闭合尖括号不会提前生成无效卡片", () => {
    const mediaLine = `MEDIA:<${WORKSPACE_ROOT}/输出/分析报告.pdf`

    expect(collapseMediaTags(mediaLine, SESSION_ID)).toBe(mediaLine)
  })

  it("仅依靠 MarkdownContent 的 sessionId 也会启用预览与下载按钮", () => {
    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <MarkdownContent sessionId={SESSION_ID}>
          {`MEDIA:${WORKSPACE_ROOT}/输出/分析报告.pdf`}
        </MarkdownContent>
      </QueryClientProvider>,
    )

    expect(html).toContain("打开文件：分析报告.pdf")
    expect(html).toContain("下载文件：分析报告.pdf")
    expect(html).not.toContain('disabled=""')
  })
})
