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
const toastApi = vi.hoisted(() => Object.assign(vi.fn(), { dismiss: vi.fn() }))
vi.mock("sonner", () => ({ toast: toastApi }))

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
      <UserProfileGate userId="user-a" productName="Blade AI">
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
    if (document.body.textContent?.includes(text)) return
    await settle()
  }
  throw new Error(`text not found: ${text}`)
}

function clickButton(text: string) {
  const button = Array.from(document.body.querySelectorAll("button")).find(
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
  it("关闭首次展示时进入主界面，资料问卷定义仍保留供设置页使用", async () => {
    profileApi.getUserProfile.mockResolvedValue({ ...emptyProfile, questionnaire: { revision: "hidden", definition: { enabled: false, title: "欢迎", description: "", questions: [] } } })
    await renderGate()
    expect(document.body.textContent).toContain("普通 Web 主应用")
    expect(document.body.querySelector('form[aria-label="完善我的资料"]')).toBeNull()
    expect(container.querySelector("[inert]")).toBeNull()
  })

  it("在主界面上方显示定高弹窗，并锁定背景滚动", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)

    await renderGate()

    expect(document.body.textContent).toContain("普通 Web 主应用")
    const background = container.querySelector<HTMLElement>("[inert]")
    expect(background?.textContent).toBe("普通 Web 主应用")
    expect(background?.hasAttribute("inert")).toBe(true)
    expect(background?.getAttribute("aria-hidden")).toBe("true")
    const dialogContent = document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')
    expect(dialogContent).not.toBeNull()
    expect(dialogContent?.className).toContain("h-[min(620px,calc(100dvh-1rem))]")
    const dialog = document.body.querySelector<HTMLElement>('form[aria-label="完善我的资料"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.querySelector(".overflow-y-auto")).not.toBeNull()
    // Radix Dialog 的滚动锁定不是直接写 body.style.overflow，是靠
    // react-remove-scroll-bar 给 body 打 data-scroll-locked 属性、配合它自己注入
    // 的 <style> 规则（body[data-scroll-locked]{overflow:hidden!important}）生效——
    // jsdom 不跑真实的 CSS 计算，只能断言属性本身存在。
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(true)
  })

  it("资料查询失败时进入普通 Web，并提供重试入口", async () => {
    profileApi.getUserProfile.mockRejectedValue(new Error("network down"))

    await renderGate()

    expect(document.body.textContent).toContain("普通 Web 主应用")
    const [message, options] = toastApi.mock.lastCall ?? []
    expect(message).toContain("不影响继续使用")
    expect(options?.action?.label).toBe("重试")
    expect(options?.dismissible).toBe(false)

    const preventDefault = vi.fn()
    profileApi.getUserProfile.mockClear()
    await act(async () => {
      options?.action?.onClick({ preventDefault })
    })
    await settle()
    expect(preventDefault).toHaveBeenCalled()
    expect(profileApi.getUserProfile).toHaveBeenCalledTimes(1)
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
    expect(document.body.textContent).toContain("普通 Web 主应用")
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
    expect(document.body.textContent).toContain("普通 Web 主应用")
  })

  it("StrictMode 下只发起一次资料查询", async () => {
    profileApi.getUserProfile.mockResolvedValue(emptyProfile)

    await renderGate(true)

    expect(profileApi.getUserProfile).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain("先让 Blade AI 更懂你")
  })
})
