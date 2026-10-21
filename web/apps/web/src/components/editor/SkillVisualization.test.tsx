// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { numberedSteps, referencedFlow, SkillFlowRefsContext, SkillVisualization } from "./SkillVisualization"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 规范形态:「执行流程」必须带 Mermaid 图,步骤列表写在图后
const SKILL_MD =
  "---\nname: c\n---\n\n## 执行流程\n\n```mermaid\nflowchart TD\n  a --> b\n```\n\n1. 读取合同\n2. 风险扫描：运行流程 `risk-scan`\n3. 写审查意见\n"
vi.mock("@/agent", () => ({ MarkdownContent: ({ children }: { children: string }) => children, skillDisplayName: () => "c" }))
vi.mock("../MermaidDiagram", () => ({ MermaidDiagram: () => null }))
vi.mock("../skill-editor/skill-info-query", () => ({ useSkillInfo: () => ({ data: {}, isLoading: false }) }))
vi.mock("@/lib/session-file-query", () => ({
  sessionFileTextQueryOptions: (sessionId: string, path: string) => ({ queryKey: [sessionId, path], queryFn: async () => SKILL_MD }),
}))

it("matches 运行流程 `x` only when flows/x.yaml exists", () => {
  expect(referencedFlow("2. **风险扫描**：运行流程 `risk-scan`", ["risk-scan"])).toBe("risk-scan")
  expect(referencedFlow("运行流程`risk-scan`", ["risk-scan"])).toBe("risk-scan")
  expect(referencedFlow("运行流程 `gone`", ["risk-scan"])).toBeNull()
  expect(referencedFlow("逐条比对模板", ["risk-scan"])).toBeNull()
})

it("draws suggestion steps dashed and the flow step as a clickable ⚡ node", async () => {
  const open = vi.fn()
  const container = document.createElement("div")
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SkillFlowRefsContext.Provider value={{ names: ["risk-scan"], open }}>
          <SkillVisualization sessionId="s" />
        </SkillFlowRefsContext.Provider>
      </QueryClientProvider>,
    )
  })
  await vi.waitFor(() => expect(container.querySelectorAll(".border-dashed")).toHaveLength(2))
  const zap = container.querySelector("button[title^='固定步骤 risk-scan']") as HTMLButtonElement
  expect(zap.textContent).toBe("风险扫描")
  await act(async () => zap.click())
  expect(open).toHaveBeenCalledWith("risk-scan")
  const details = container.querySelector("details") as HTMLDetailsElement
  expect(details.open).toBe(false)
  expect(details.textContent).toContain("写审查意见")
  root.unmount()
})

it("keeps continuation lines with their numbered step so nested 运行流程 refs are found", () => {
  const steps = numberedSteps(["1. 读取合同", "2. 风险扫描", "- 运行流程 `risk-scan`", "```mermaid", "3. 不是步骤", "```", "3. 写意见"])
  expect(steps.map((step) => step.label)).toEqual(["读取合同", "风险扫描", "写意见"])
  expect(referencedFlow(steps[1].text, ["risk-scan"])).toBe("risk-scan")
  expect(referencedFlow(steps[0].text, ["risk-scan"])).toBeNull()
  const trailing = numberedSteps(["1. 收集", "2. 输出", "失败处理：运行流程 `recovery`"])
  expect(referencedFlow(trailing[1].text, ["recovery"])).toBeNull()
})
