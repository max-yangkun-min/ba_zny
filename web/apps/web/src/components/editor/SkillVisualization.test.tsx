// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { numberedSteps, parseSkill, referencedFlow, SkillFlowRefsContext, SkillVisualization, skillSteps, stepsDiagram } from "./SkillVisualization"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 规范形态:「执行流程」必须带 Mermaid 图,步骤列表写在图后
const SKILL_MD =
  "---\nname: c\n---\n\n## 何时使用\n\n审合同时。\n\n## 执行流程\n\n```mermaid\nflowchart TD\n  a --> b\n```\n\n1. 读取合同\n2. 风险扫描：运行流程 `risk-scan`\n3. 确认重点：问用户哪些条款要重点看\n4. 写审查意见\n"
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

it("draws SKILL.md steps as a vertical outline: suggestion, ask and clickable ⚡ flow steps", async () => {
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
  await vi.waitFor(() => expect(container.querySelectorAll("[data-kind]")).toHaveLength(4))
  const kinds = [...container.querySelectorAll("[data-kind]")].map((el) => el.getAttribute("data-kind"))
  expect(kinds).toEqual(["suggest", "flow", "ask", "suggest"])
  const zap = container.querySelector("button[title^='固定步骤 risk-scan']") as HTMLButtonElement
  expect(zap.textContent).toContain("风险扫描")
  await act(async () => zap.click())
  expect(open).toHaveBeenCalledWith("risk-scan")
  // 点普通步骤展开原文
  await act(async () => (container.querySelector("[data-kind='ask']") as HTMLButtonElement).click())
  expect(container.textContent).toContain("问用户哪些条款要重点看")
  // 不是步骤的节收进右侧
  expect(container.textContent).toContain("何时使用")
  root.unmount()
})

it("finds steps under 怎么做 / ### 小节, and keeps numbered items", () => {
  const plain = parseSkill("---\nname: 标题生成\ndescription: >\n  起 3 个标题\n---\n\n## 何时使用\n\n起标题时。\n\n## 怎么做\n\n1. 先确认摘要\n2. 写 3 个标题：\n   - 稳重\n3. 按格式输出\n")
  expect(plain.name).toBe("标题生成")
  expect(plain.description).toBe("起 3 个标题")
  expect(skillSteps(plain.sections).steps.map((step) => step.label)).toEqual(["先确认摘要", "写 3 个标题", "按格式输出"])
  const subs = parseSkill("## 执行流程\n\n### 步骤 1：收原文\n\n请用户贴全文。\n\n### 步骤 2：体检\n\n运行流程 `check`。\n")
  expect(skillSteps(subs.sections).steps.map((step) => step.label)).toEqual(["收原文", "体检"])
  expect(skillSteps(parseSkill("## 何时使用\n\n随时。\n").sections).steps).toEqual([])
  // 嵌套编号归到上一步；编号列表优先于「输入格式」这类 ### 小节
  const nested = parseSkill("## 执行流程\n\n1. 准备\n   1. 下载\n   2. 解压\n2. 执行\n\n### 输入格式\n\nJSON\n")
  expect(skillSteps(nested.sections).steps.map((step) => step.label)).toEqual(["准备", "执行"])
  // 明确的步骤节优先于「工具使用方法」
  const ordered = parseSkill("## 工具使用方法\n\n1. 调 A\n\n## 怎么做\n\n1. 真步骤\n")
  expect(skillSteps(ordered.sections).steps.map((step) => step.label)).toEqual(["真步骤"])
  // 只有 Mermaid 图、没有编号步骤时退回画那张图
  const mermaidOnly = parseSkill("## 执行流程\n\n```mermaid\nflowchart TD\n  a --> b\n```\n")
  expect(skillSteps(mermaidOnly.sections).steps).toEqual([])
  expect(stepsDiagram(mermaidOnly.sections)).toBe("flowchart TD\n  a --> b")
  // 头里有解析器认不出的行时仍取到名称和描述
  expect(parseSkill("---\nname: x\ndescription: 说明\nallowed-tools:\n- Bash\n---\n").description).toBe("说明")
})

it("keeps continuation lines with their numbered step so nested 运行流程 refs are found", () => {
  const steps = numberedSteps(["1. 读取合同", "2. 风险扫描", "- 运行流程 `risk-scan`", "```mermaid", "3. 不是步骤", "```", "3. 写意见"])
  expect(steps.map((step) => step.label)).toEqual(["读取合同", "风险扫描", "写意见"])
  expect(referencedFlow(steps[1].text, ["risk-scan"])).toBe("risk-scan")
  expect(referencedFlow(steps[0].text, ["risk-scan"])).toBeNull()
  const trailing = numberedSteps(["1. 收集", "2. 输出", "失败处理：运行流程 `recovery`"])
  expect(referencedFlow(trailing[1].text, ["recovery"])).toBeNull()
})
