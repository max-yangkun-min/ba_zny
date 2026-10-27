// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import yaml from "js-yaml"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useSkillCreatorStore } from "@/stores/workbench-store"
import { SkillFlowEditPanel } from "./SkillFlowEditPanel"
import { SkillFlowView } from "./SkillFlowView"

const state = vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  return { files: {} as Record<string, string>, writeFile: vi.fn(), check: vi.fn(), streaming: false, client: null as import("@tanstack/react-query").QueryClient | null }
})
vi.mock("@/agent/api/sessions", () => ({ listDir: vi.fn(async () => []), writeFile: state.writeFile }))
vi.mock("@/agent/runtime/use-agent-session", () => ({
  useSessionState: (_sessionId: string, select: (s: { isStreaming: boolean }) => unknown) =>
    select({ isStreaming: state.streaming }),
}))
vi.mock("@/agent", () => ({
  apiFetch: state.check,
  skillsApi: { listInstalledRegistrySkills: vi.fn(async () => []) },
}))
vi.mock("@/lib/session-file-query", () => ({
  sessionFileTextQueryOptions: (sessionId: string, path: string) => ({
    queryKey: ["session-file", sessionId, path],
    queryFn: async () => state.files[path],
  }),
  fetchSessionFileText: vi.fn(async (_sessionId: string, path: string) => state.files[path]),
  setSessionFileText: vi.fn(),
}))

const FLOW = "steps:\n  - id: a\n    type: command\n    command: date\n  - id: b\n    type: agent\n    prompt: 总结 {{a}}\n"
const SKILL_MD = "---\nname: demo\ndescription: 演示\n---\n\n## 何时使用\n\n演示时。\n\n## 执行流程\n\n```mermaid\nflowchart TD\n  x --> y\n```\n"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  state.files = { "skill_data/flows/main.yaml": FLOW, "skill_data/SKILL.md": SKILL_MD }
  state.writeFile.mockReset().mockImplementation(async (_sid: string, path: string, content: string) => {
    state.files[path] = content
    return { success: true }
  })
  state.check.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return { error: null }
    const name = new URL(url, "http://x").searchParams.get("name")
    return { error: null, content: state.files[`skill_data/flows/${name}.yaml`] ?? null }
  })
  state.streaming = false
  useSkillCreatorStore.setState({ flowEdit: null, chatDraft: null })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  state.client = client
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <SkillFlowView sessionId="s1" names={["main"]} />
        <SkillFlowEditPanel sessionId="s1" />
      </QueryClientProvider>,
    ),
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const button = (text: string) => {
  const hit = [...container.querySelectorAll("button")].find((el) => el.textContent?.includes(text))
  if (!hit) throw new Error(`没有按钮：${text}`)
  return hit
}
const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })))
const type = (el: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(() => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value)
    el.dispatchEvent(new Event("input", { bubbles: true }))
  })

it("edits on the canvas, then writes the flow and the SKILL.md chart back and tells the chat", async () => {
  await vi.waitFor(() => button("人工编辑"))
  click(button("人工编辑"))
  expect(button("完成，回到对话")).toBeTruthy()

  click(button("命令沙盒里直接跑"))
  expect(container.textContent).toContain("未填完整")
  expect(button("完成，回到对话").disabled).toBe(true)
  const command = container.querySelector("textarea") as HTMLTextAreaElement
  type(command, "echo {{b}}")
  expect(container.textContent).not.toContain("未填完整")

  const drop = new Event("drop", { bubbles: true, cancelable: true })
  Object.defineProperty(drop, "dataTransfer", {
    value: { types: ["application/x-blade-flow-step"], getData: () => JSON.stringify({ kind: "move", id: "s1" }) },
  })
  const firstGap = container.querySelector(".h-8.w-44") as HTMLElement
  act(() => firstGap.dispatchEvent(drop))
  expect(container.textContent).toContain("引用 {{b}} 在这一步之前还没有值")
  type(container.querySelector("textarea") as HTMLTextAreaElement, "echo start")

  click(button("完成，回到对话"))
  await vi.waitFor(() => expect(useSkillCreatorStore.getState().flowEdit).toBeNull())
  const flow = yaml.load(state.files["skill_data/flows/main.yaml"]) as { steps: { id: string; command?: string }[] }
  expect(flow.steps.map((step) => step.id)).toEqual(["s1", "a", "b"])
  expect(flow.steps[0].command).toBe("echo start")
  expect(state.files["skill_data/SKILL.md"]).toContain("## 何时使用\n\n演示时。")
  expect(state.files["skill_data/SKILL.md"]).toContain("n_s1 --> n_a")
  expect(useSkillCreatorStore.getState().chatDraft?.text).toMatch(/已同步画布改动 \d+ 处：flows\/main\.yaml，SKILL\.md 的执行流程图已同步/)

})

it("refreshes the flow list before closing the draft, so a recreated flow stays open", async () => {
  const refetch = vi.spyOn(state.client!, "refetchQueries")
  await vi.waitFor(() => button("人工编辑"))
  click(button("人工编辑"))
  click(button("命令沙盒里直接跑"))
  type(container.querySelector("textarea") as HTMLTextAreaElement, "date")
  click(button("完成，回到对话"))
  await vi.waitFor(() => expect(useSkillCreatorStore.getState().flowEdit).toBeNull())
  expect(refetch).toHaveBeenCalledWith({ queryKey: ["file-tree", "s1", "skill_data/flows"] })
})

it("asks before overwriting a file that changed while editing", async () => {
  await vi.waitFor(() => button("人工编辑"))
  click(button("人工编辑"))
  click(button("命令沙盒里直接跑"))
  type(container.querySelector("textarea") as HTMLTextAreaElement, "date")
  state.files["skill_data/flows/main.yaml"] = `${FLOW}# 助手刚改过\n`

  click(button("完成，回到对话"))
  await vi.waitFor(() => expect(container.textContent).toContain("编辑期间这个文件被改过了"))
  expect(state.writeFile).not.toHaveBeenCalled()
  click(button("完成，回到对话"))
  await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalled())
})

it("keeps editing and writes nothing when the runtime rules reject the draft", async () => {
  await vi.waitFor(() => button("人工编辑"))
  click(button("人工编辑"))
  click(button("命令沙盒里直接跑"))
  type(container.querySelector("textarea") as HTMLTextAreaElement, "echo don't")
  const read = state.check.getMockImplementation()
  state.check.mockImplementation(async (url: string, init?: RequestInit) =>
    init?.method === "POST" ? { error: "main.yaml 不合法: 引号或 $( 未闭合" } : read?.(url, init),
  )
  click(button("完成，回到对话"))
  await vi.waitFor(() => expect(container.textContent).toContain("运行时会拒绝，没有保存"))
  expect(state.writeFile).not.toHaveBeenCalled()
  expect(useSkillCreatorStore.getState().flowEdit).not.toBeNull()
})

it("deletes the selected node with the Delete key, but not while typing in a field", async () => {
  await vi.waitFor(() => button("人工编辑"))
  click(button("人工编辑"))
  act(() => useSkillCreatorStore.getState().selectFlowStep("a"))
  const key = (target: EventTarget) =>
    act(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })))
  key(container.querySelector("textarea") as HTMLTextAreaElement)
  expect(useSkillCreatorStore.getState().flowEdit?.flow.steps.map((step) => step.id)).toEqual(["a", "b"])
  key(document.body)
  expect(useSkillCreatorStore.getState().flowEdit?.flow.steps.map((step) => step.id)).toEqual(["b"])
  expect(useSkillCreatorStore.getState().flowEdit?.selectedId).toBeNull()
})
