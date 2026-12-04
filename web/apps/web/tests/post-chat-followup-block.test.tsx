import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { BladeClient } from "@blade-hq/agent-client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { Router } from "wouter"

vi.mock("../src/agent/api/client", () => ({
  getAuthedUrl: (path: string) => path,
}))

import { PostChatFollowupBlock } from "@blade-hq/agent-react/internal"
import { BladeClientProvider } from "../src/agent/provider"

const client = {} as BladeClient

describe("会话结束总结", () => {
  it("把成果、小结和下一步按顺序放入同一个容器，并区分成果图标", () => {
    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <Router ssrPath="/chat/session-1">
          <BladeClientProvider client={client}>
            <PostChatFollowupBlock
              sessionId="session-1"
              isViewer={false}
              followup={{
                assistant_entry_id: "assistant-1",
                recaption: "本轮已完成。",
                suggestions: ["继续优化"],
                final_artifacts: [
                  { kind: "file", target: "输出/报告.pdf", label: "分析报告" },
                  { kind: "file", target: "输出/演示.mp4", label: "演示视频" },
                  { kind: "link", target: "https://example.com", label: "成果网站" },
                ],
              }}
            />
          </BladeClientProvider>
        </Router>
      </QueryClientProvider>,
    )

    expect(html.indexOf("本轮小结")).toBeLessThan(html.indexOf("分析报告"))
    expect(html.indexOf("分析报告")).toBeLessThan(html.indexOf("下一步可以"))
    expect(html.indexOf("本轮小结")).toBeLessThan(html.indexOf("下一步可以"))
    expect(html).toContain('data-artifact-kind="file"')
    expect(html).toContain('data-artifact-kind="video"')
    expect(html).toContain('data-artifact-kind="website"')
    expect(html).toContain("打开文件：演示视频")
    expect(html).toContain("下载文件：演示视频")
  })

  it("本地网站成果使用会话内浏览器按钮", () => {
    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <Router ssrPath="/chat/session-1">
          <BladeClientProvider client={client}>
            <PostChatFollowupBlock
              sessionId="session-1"
              isViewer={false}
              followup={{
                assistant_entry_id: "assistant-1",
                recaption: "应用已生成。",
                suggestions: [],
                final_artifacts: [
                  { kind: "link", target: "http://localhost:5173", label: "本地应用" },
                ],
              }}
            />
          </BladeClientProvider>
        </Router>
      </QueryClientProvider>,
    )

    expect(html).toContain("<button")
    expect(html).toContain("本地应用")
    expect(html).not.toContain('href="http://localhost:5173"')
  })
})
