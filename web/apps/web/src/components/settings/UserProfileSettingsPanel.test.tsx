// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const profileApi = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  saveUserProfile: vi.fn(),
  skipUserProfile: vi.fn(),
  clearUserProfile: vi.fn(),
}))

vi.mock("@/agent", () => ({ userProfileApi: profileApi }))
vi.mock("@/agent/api/public-config", () => ({
  useAgentAppearance: () => ({ productName: "客户助手" }),
}))

import { UserProfileSettingsPanel } from "./UserProfileSettingsPanel"

const existingProfile = {
  work_identity: ["供应链", "市场 / 运营"],
  primary_goal: ["分析和整理信息"],
  coding_experience: "我偶尔会写",
  result_preference: "两者都看",
  response_effort: 8,
  onboarding_handled: true,
  updated_at: "2026-08-12T10:00:00Z",
}

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function waitForText(text: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (document.body.textContent?.includes(text)) return
    await settle()
  }
  throw new Error(`text not found: ${text}`)
}

async function renderPanel() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <UserProfileSettingsPanel userId="user-a" />
      </QueryClientProvider>,
    )
    await Promise.resolve()
  })
  await settle()
}

function clickButton(text: string) {
  const button = Array.from(document.body.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === text,
  )
  if (!button) throw new Error(`button not found: ${text}`)
  act(() => button.click())
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  profileApi.getUserProfile.mockReset()
  profileApi.saveUserProfile.mockReset()
  profileApi.skipUserProfile.mockReset()
  profileApi.clearUserProfile.mockReset()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("设置中的我的资料", () => {
  it("回显自定义中文值、引导状态和最近更新时间", async () => {
    profileApi.getUserProfile.mockResolvedValue(existingProfile)

    await renderPanel()

    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')?.value,
    ).toBe("供应链")
    expect(document.body.textContent).toContain("已处理")
    expect(document.body.textContent).toContain("2026")
  })

  it("后台重新读取资料时保留尚未保存的输入", async () => {
    profileApi.getUserProfile.mockResolvedValue(existingProfile)
    await renderPanel()

    const input = document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')
    setInput(input as HTMLInputElement, "尚未保存的修改")
    await act(async () => {
      queryClient.setQueryData(["user-profile", "user-a"], {
        ...existingProfile,
        work_identity: ["另一标签页的值"],
      })
      await Promise.resolve()
    })

    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')?.value,
    ).toBe("尚未保存的修改")
  })

  it("保存时复用表单序列化，并保留中文纯文本", async () => {
    profileApi.getUserProfile.mockResolvedValue(existingProfile)
    profileApi.saveUserProfile.mockImplementation(async (payload) => ({
      ...existingProfile,
      ...payload,
      updated_at: "2026-08-12T11:00:00Z",
    }))
    await renderPanel()

    const input = document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')
    setInput(input as HTMLInputElement, "  战略顾问  ")
    clickButton("保存资料")
    await waitForText("资料已保存")

    expect(profileApi.saveUserProfile).toHaveBeenCalledWith({
      work_identity: ["市场 / 运营", "战略顾问"],
      primary_goal: ["分析和整理信息"],
      coding_experience: "我偶尔会写",
      result_preference: "两者都看",
      response_effort: 8,
    })
    expect(document.body.textContent).toContain("资料已保存")
  })

  it("清除失败时保留当前输入，并显示业务错误", async () => {
    profileApi.getUserProfile.mockResolvedValue(existingProfile)
    profileApi.clearUserProfile.mockRejectedValue(new Error("server failure"))
    await renderPanel()

    const input = document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')
    setInput(input as HTMLInputElement, "尚未保存的修改")
    clickButton("清除全部资料")
    expect(document.body.textContent).toContain("回答速度与质量会恢复为 5")
    expect(document.body.textContent).toContain("首次引导状态不会重置")
    clickButton("确认清除")
    await waitForText("资料清除失败")

    expect(profileApi.clearUserProfile).toHaveBeenCalledTimes(1)
    expect(
      document.body.querySelector<HTMLInputElement>('[aria-label="请补充你的工作类型"]')?.value,
    ).toBe("尚未保存的修改")
    expect(document.body.textContent).toContain("资料清除失败，请检查网络后重试")
  })

  it("确认清除后清空四项资料，但继续显示引导已处理", async () => {
    profileApi.getUserProfile.mockResolvedValue(existingProfile)
    profileApi.clearUserProfile.mockResolvedValue({
      work_identity: [],
      primary_goal: [],
      coding_experience: null,
      result_preference: null,
      response_effort: 5,
      onboarding_handled: true,
      updated_at: "2026-08-12T12:00:00Z",
    })
    await renderPanel()

    clickButton("清除全部资料")
    clickButton("确认清除")
    await waitForText("资料已清除")

    expect(profileApi.clearUserProfile).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[aria-label="请补充你的工作类型"]')).toBeNull()
    expect(document.body.textContent).toContain("已处理")
  })
})
