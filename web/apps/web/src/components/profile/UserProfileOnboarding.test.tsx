// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const profileApi = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  saveUserProfile: vi.fn(),
  skipUserProfile: vi.fn(),
  clearUserProfile: vi.fn(),
}))

vi.mock("@/agent", () => ({ userProfileApi: profileApi }))

import { UserProfileGate } from "./UserProfileOnboarding"

const emptyProfile = {
  work_identity: [],
  primary_goal: [],
  coding_experience: null,
  result_preference: null,
  response_effort: 5,
  onboarding_handled: false,
  updated_at: null,
}

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function renderGate(strict = false) {
  const content = (
    <QueryClientProvider client={queryClient}>
      <UserProfileGate userId="user-a">
        <div>普通 Web 主应用</div>
      </UserProfileGate>
    </QueryClientProvider>
  )
  await act(async () => {
    root.render(strict ? <StrictMode>{content}</StrictMode> : content)
    await Promise.resolve()
  })
  await settle()
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function waitForText(text: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (container.textContent?.includes(text)) return
    await settle()
  }
  throw new Error(`text not found: ${text}`)
}

function clickButton(text: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === text,
  )
  if (!button) throw new Error(`button not found: ${text}`)
  act(() => button.click())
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

describe("首次认证后的资料引导", () => {
  it("在主界面上方显示定高弹窗，并锁定背景滚动", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)

    await renderGate()

    expect(container.textContent).toContain("普通 Web 主应用")
    const background = Array.from(container.querySelectorAll<HTMLElement>("div")).find(
      (element) => element.textContent === "普通 Web 主应用",
    )
    expect(background?.hasAttribute("inert")).toBe(true)
    expect(background?.getAttribute("aria-hidden")).toBe("true")
    const dialog = container.querySelector<HTMLElement>('form[aria-label="完善我的资料"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.className).toContain("h-[min(620px,calc(100dvh-1rem))]")
    expect(dialog?.querySelector(".overflow-y-auto")).not.toBeNull()
    expect(document.body.style.overflow).toBe("hidden")
  })

  it("资料查询失败时进入普通 Web，并提供重试入口", async () => {
    profileApi.getUserProfile.mockRejectedValue(new Error("network down"))

    await renderGate()

    expect(container.textContent).toContain("普通 Web 主应用")
    expect(container.textContent).toContain("不影响继续使用")
    expect(container.textContent).toContain("重试")
  })

  it("四项全空也可以保存并进入主应用", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)
    profileApi.saveUserProfile.mockResolvedValue({
      ...emptyProfile,
      onboarding_handled: true,
      updated_at: "2026-08-12T10:00:00Z",
    })

    await renderGate()
    clickButton("保存并开始使用")
    await waitForText("普通 Web 主应用")

    expect(profileApi.saveUserProfile).toHaveBeenCalledWith({
      work_identity: [],
      primary_goal: [],
      coding_experience: null,
      result_preference: null,
      response_effort: 5,
    })
    expect(container.textContent).toContain("普通 Web 主应用")
  })

  it("稍后再说只调用 skip，不保存表单", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)
    profileApi.skipUserProfile.mockResolvedValue({
      ...emptyProfile,
      onboarding_handled: true,
      updated_at: "2026-08-12T10:00:00Z",
    })

    await renderGate()
    clickButton("稍后再说")
    await waitForText("普通 Web 主应用")

    expect(profileApi.skipUserProfile).toHaveBeenCalledTimes(1)
    expect(profileApi.saveUserProfile).not.toHaveBeenCalled()
    expect(container.textContent).toContain("普通 Web 主应用")
  })

  it("StrictMode 下只发起一次资料查询", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)

    await renderGate(true)

    expect(profileApi.getUserProfile).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("先让 Blade AI 更懂你")
  })
})
