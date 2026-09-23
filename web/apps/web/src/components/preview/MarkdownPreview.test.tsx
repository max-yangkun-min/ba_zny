// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarkdownPreview } from "./MarkdownPreview"

vi.mock("../../agent/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agent/api/client")>(),
  getAuthedUrl: (path: string) => path,
}))

vi.hoisted(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
})

const { renderMermaid } = vi.hoisted(() => ({
  renderMermaid: vi.fn(async (_id: string, chart: string) => {
    if (chart.includes("broken")) throw new Error("invalid diagram")
    return { svg: `<svg data-chart="rendered"><text>${chart}</text></svg>` }
  }),
}))

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: renderMermaid,
  },
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  renderMermaid.mockClear()
})

async function render(markdown: string) {
  await act(async () => root.render(<MarkdownPreview content={markdown} sessionId="session-1" />))
}

describe("MarkdownPreview Mermaid rendering", () => {
  it("renders mermaid fences as diagrams without changing other markdown", async () => {
    await render(`# 报告

| 项目 | 状态 |
| --- | --- |
| 预览 | 完成 |

\`\`\`typescript
const value = 1
\`\`\`

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\``)

    await vi.waitFor(() => {
      expect(container.querySelector('svg[data-chart="rendered"]')).not.toBeNull()
    })

    expect(renderMermaid).toHaveBeenCalledWith(expect.stringMatching(/^mermaid-/), "flowchart LR\n  A --> B")
    expect(container.querySelector("h1")?.textContent).toBe("报告")
    expect(container.querySelector("table")?.textContent).toContain("预览")
    expect(container.querySelector("code.language-typescript")?.textContent).toContain(
      "const value = 1",
    )
  })

  it("falls back to the original code when a mermaid fence cannot be parsed", async () => {
    await render(`前文

\`\`\`mermaid
broken diagram
\`\`\`

后文`)

    await vi.waitFor(() => {
      expect(container.textContent).toContain("图表暂时无法显示，已保留原始内容")
    })

    expect(container.querySelector("code.language-mermaid")?.textContent).toBe("broken diagram")
    expect(container.textContent).toContain("前文")
    expect(container.textContent).toContain("后文")
  })
})

describe("MarkdownPreview image paths", () => {
  it("resolves relative images beside the markdown file", async () => {
    await act(async () => root.render(
      <MarkdownPreview
        content="![图](../images/figure.png)"
        sessionId="session-1"
        filePath="reports/steps/explanation.md"
      />,
    ))

    expect(container.querySelector("img")?.getAttribute("src"))
      .toContain("/api/sessions/session-1/files/reports%2Fimages%2Ffigure.png")
  })

  it("keeps chat images relative to the workspace root", async () => {
    await render("![图](figure.png)")

    expect(container.querySelector("img")?.getAttribute("src"))
      .toContain("/api/sessions/session-1/files/figure.png")
  })

  it("resolves a file's workspace-root image path without its directory", async () => {
    await act(async () => root.render(
      <MarkdownPreview
        content="![图](/assets/figure.png)"
        sessionId="session-1"
        filePath="reports/explanation.md"
      />,
    ))

    expect(container.querySelector("img")?.getAttribute("src"))
      .toContain("/api/sessions/session-1/files/assets%2Ffigure.png")
  })

  it("resolves reference-style images beside the markdown file", async () => {
    await act(async () => root.render(
      <MarkdownPreview
        content={"![图][figure]\n\n[figure]: ../images/figure.png"}
        sessionId="session-1"
        filePath="reports/steps/explanation.md"
      />,
    ))

    expect(container.querySelector("img")?.getAttribute("src"))
      .toContain("/api/sessions/session-1/files/reports%2Fimages%2Ffigure.png")
  })
})
