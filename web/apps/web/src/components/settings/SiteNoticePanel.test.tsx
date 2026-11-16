// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  settings: { enabled: false, title: "", body: "", notice_id: "" },
  update: vi.fn(async (input: { enabled: boolean; title: string; body: string }) => ({
    ...input,
    enabled: input.enabled && Boolean(input.title || input.body),
    notice_id: input.title || input.body ? "n1" : "",
  })),
  setFeatures: vi.fn(),
}))

vi.mock("@/agent/api/site-notice-config", () => ({
  getSiteNoticeSettings: async () => mocks.settings,
  updateSiteNoticeSettings: mocks.update,
}))

vi.mock("@/agent/stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: Object.assign(() => undefined, {
    getState: () => ({ setFeatures: mocks.setFeatures }),
  }),
}))

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { SiteNoticePanel } from "./SiteNoticePanel"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.settings = { enabled: false, title: "", body: "", notice_id: "" }
  mocks.update.mockClear()
  mocks.setFeatures.mockClear()
  container = document.createElement("div")
  document.body.appendChild(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
})

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SiteNoticePanel />
      </QueryClientProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function typeInto(placeholder: string, value: string) {
  const field = [...container.querySelectorAll("input, textarea")].find(
    (item) => item.getAttribute("placeholder") === placeholder,
  ) as HTMLInputElement | HTMLTextAreaElement | undefined
  expect(field).toBeTruthy()
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      "value",
    )!.set!
    setter.call(field, value)
    field!.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

function findButton(label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)
}

describe("SiteNoticePanel", () => {
  it("没有内容时发布按钮不可用，也不出预览", async () => {
    await render()

    expect((findButton("发布通知") as HTMLButtonElement).disabled).toBe(true)
    expect(container.textContent).not.toContain("首页效果预览")
  })

  it("填了内容就会出现预览，点发布后带上 enabled=true 保存", async () => {
    await render()

    typeInto("比如：周五晚系统维护", "系统维护")
    typeInto("想告诉用户的说明，可以写多行", "周五 22:00 停机")

    expect(container.textContent).toContain("首页效果预览")
    expect(container.textContent).toContain("周五 22:00 停机")

    await act(async () => {
      findButton("发布通知")!.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.update).toHaveBeenCalledWith({
      enabled: true,
      title: "系统维护",
      body: "周五 22:00 停机",
    })
    expect(mocks.setFeatures).toHaveBeenCalledWith({
      siteNotice: { enabled: true, title: "系统维护", body: "周五 22:00 停机", notice_id: "n1" },
    })
  })

  it("已经在展示时给出停止入口", async () => {
    mocks.settings = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }

    await render()

    expect(container.textContent).toContain("展示中")
    expect(findButton("保存修改")).toBeTruthy()
    const stop = findButton("停止展示（内容保留）")
    expect(stop).toBeTruthy()

    await act(async () => {
      stop!.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.update).toHaveBeenCalledWith({ enabled: false, title: "维护", body: "周五停机" })
  })
})
