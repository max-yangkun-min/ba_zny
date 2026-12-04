// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import type { HomeCase } from "@/agent/api/home-cases"
import { SkillUseCases } from "./SkillUseCases"

const navigate = vi.hoisted(() => vi.fn())
const readCases = vi.hoisted(() => vi.fn())
vi.mock("wouter", () => ({ useLocation: () => ["/skills", navigate] }))
vi.mock("@/agent/api/home-cases", () => ({
  readSkillCases: readCases,
  skillCasesKey: ["skill-cases"],
  caseDetailKey: (id: string) => ["case", id],
  readCase: vi.fn(),
}))
vi.mock("@/agent/api/client", () => ({ getAuthedUrl: (path: string) => path }))

function item(index: number): HomeCase {
  return {
    id: `case-${index}`, name: `案例${index}`, description: "整理用例", prompt: "写报告",
    skills: ["org/report"], cover_url: null, file_count: 0, files: [], has_process: false,
  }
}

it("shows the first three cases in library order and can open a case to prefill home", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const query = new QueryClient()
  readCases.mockResolvedValue([item(4), item(2), item(1), item(3)])
  try {
    await act(async () => root.render(<QueryClientProvider client={query}><SkillUseCases skillId="org/report" /></QueryClientProvider>))
    await vi.waitFor(() => expect(container.querySelectorAll("button").length).toBe(3))
    expect(readCases).toHaveBeenCalledWith("org/report", expect.any(AbortSignal))
    const buttons = [...container.querySelectorAll("button")]
    expect(buttons.map((button) => button.querySelector("[title]")?.textContent)).toEqual(["案例4", "案例2", "案例1"])
    await import("./HomeCaseDialog")
    await act(async () => {
      buttons[0].click()
      await vi.dynamicImportSettled()
    })
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeTruthy())
    const same = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "做同款")
    expect(same).toBeDefined()
    await act(async () => same!.click())
    expect(navigate).toHaveBeenCalledWith("/chat?use_case=case-4")
  } finally {
    await act(async () => root.unmount())
    query.clear()
    container.remove()
  }
})
