// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import type { QuestionnaireDefinition } from "@/agent/api/user-profile"
import { OnboardingPanel } from "./OnboardingPanel"

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock("@/agent/api/client", () => ({ apiFetch }))
vi.mock("@/agent/api/public-config", () => ({ useAgentAppearance: () => ({ productName: "Blade AI" }) }))
vi.mock("@/agent", () => {
  const state = { user: { id: "admin" } }
  return {
    useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), {
      getState: () => state,
    }),
  }
})

it("previews the draft and only saves its questionnaire definition", async () => {
  const original: QuestionnaireDefinition = {
    enabled: true,
    title: "欢迎使用 {product_name}",
    description: "请完善资料",
    questions: [{
      id: "team", kind: "single", title: "你所在的部门", options: ["财务", "法务"],
      prompt_label: "部门", prompt_hint: "", allow_other: false,
    }],
  }
  apiFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === "PUT" ? JSON.parse(String(init.body)) : original,
  )
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const client = new QueryClient()
  const button = (text: string) =>
    Array.from(container.querySelectorAll("button")).find((item) => item.textContent === text)!
  const waitForText = async (selector: string, text: string) => {
    for (let attempt = 0; attempt < 20 && !container.querySelector(selector)?.textContent?.includes(text); attempt += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
    expect(container.querySelector(selector)?.textContent).toContain(text)
  }

  try {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><OnboardingPanel /></QueryClientProvider>)
    })
    await waitForText("aside", "欢迎使用 Blade AI")
    expect(button("保存问卷").disabled).toBe(true)

    await act(async () => {
      const title = container.querySelector<HTMLInputElement>('input[value="欢迎使用 {product_name}"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "新的 {product_name} 欢迎页")
      title.dispatchEvent(new Event("input", { bubbles: true }))
      container.querySelector<HTMLInputElement>('aside input[type="radio"]')!.click()
    })
    expect(container.querySelector("aside")?.textContent).toContain("新的 Blade AI 欢迎页")

    await act(async () => button("保存问卷").click())
    await waitForText("output", "问卷已保存。")
    const [path, request] = apiFetch.mock.calls.find(([, init]) => init?.method === "PUT")!
    expect(path).toBe("/api/admin/onboarding")
    expect(JSON.parse(request.body)).toEqual({ ...original, title: "新的 {product_name} 欢迎页" })
  } finally {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})
