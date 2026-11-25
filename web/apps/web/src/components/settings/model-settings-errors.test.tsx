// @vitest-environment jsdom
import type { RuntimeModelConfigCollection } from "@/agent"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { adminModelConfigApi } from "./model-config-api"
import { ModelConfigPanel } from "./ModelConfigPanel"
import { ModelProbeReport } from "./ModelProbeReport"
import { PersonalModelsPanel } from "./PersonalModelsPanel"

const mocks = vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  return {
    start: vi.fn(),
    getRun: vi.fn(),
    get: vi.fn(),
    sync: vi.fn(),
    createProvider: vi.fn(),
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  }
})

vi.mock("@/agent", () => ({
  modelConfigApi: {},
  dryRunModelRequest: vi.fn(),
  createModelProbeRun: mocks.start,
  getModelProbeRun: mocks.getRun,
}))
vi.mock("./model-config-api", () => ({
  adminModelConfigApi: { get: mocks.get, syncAllProviders: mocks.sync },
  personalModelConfigApi: { get: mocks.get, createProvider: mocks.createProvider },
}))
vi.mock("sonner", () => ({ toast: mocks.toast }))

const collection = {
  service: {
    name: "测试服务",
    base_url: "https://models.example.com/v1",
    api_key_configured: false,
    thinking_request_format: "auto",
    effective_thinking_request_format: "none",
    thinking_off_mode: "unsupported",
    thinking_off_mode_label: "",
    thinking_off_supported: false,
    auth_mode: "none",
    dialect: "default",
    suggested_dialect: "default",
    suggested_matched_by: "fallback",
    suggested_evidence: "",
  },
  providers: [],
  items: [],
  dialects: [],
  default_model_id: "",
  default_source: "none",
  admin_default_model_id: null,
  admin_default_available: false,
  source: "saved",
  catalog_incomplete: false,
  catalog_stale: false,
} satisfies RuntimeModelConfigCollection

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeEach(() => {
  vi.resetAllMocks()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } } })
  mocks.get.mockResolvedValue(collection)
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
  vi.useRealTimers()
})

async function render(children: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}>{children}</QueryClientProvider>))
}

function button(label: string) {
  const match = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  if (!match) throw new Error(`找不到按钮 ${label}`)
  return match
}

async function click(label: string) {
  await act(async () => button(label).click())
}

async function startProbe() {
  mocks.start.mockResolvedValue({ id: "probe" })
  await render(
    <ModelProbeReport
      modelId="example"
      disabled={false}
      onApplied={vi.fn()}
      onApplyDraft={vi.fn()}
      currentValues={{
        dialect: "default",
        maxTokensField: "",
        sendToolChoice: true,
        supportsText: true,
        supportsVision: false,
        supportsStreamUsage: false,
        reasoningEffortMap: {},
      }}
      dialectReasoningMaps={{}}
    />,
  )
  await click("自动测试")
}

it("探测查询失败后停止轮询，可重试原查询并关闭弹窗", async () => {
  vi.useFakeTimers()
  mocks.getRun.mockRejectedValue(new Error("检测服务暂时不可用"))
  await startProbe()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(document.querySelector("[role=alert]")?.textContent).toBe("检测服务暂时不可用")

  await act(async () => vi.advanceTimersByTimeAsync(2_000))
  expect(mocks.getRun).toHaveBeenCalledTimes(1)

  await click("重试查询")
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(mocks.getRun.mock.calls).toEqual([["probe"], ["probe"]])
  expect(mocks.start).toHaveBeenCalledTimes(1)

  await click("关闭")
  expect(document.querySelector("[role=dialog]")).toBeNull()
  expect(button("自动测试").disabled).toBe(false)
})

it("探测完成但缺少报告时显示原因并允许关闭", async () => {
  mocks.getRun.mockResolvedValue({ id: "probe", status: "completed" })
  await startProbe()
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("没有收到检测报告"))
  expect(button("重试查询").disabled).toBe(false)
  await click("关闭")
  expect(button("自动测试").disabled).toBe(false)
})

it.each([
  [{ provider_errors: { gateway: "服务未响应" } }, "服务未响应"],
  [{ catalog_stale: true }, "上次的模型列表"],
  [{ catalog_incomplete: true }, "可能未显示"],
])("目录刷新响应有异常时给出警告 (%j)", async (flags, reason) => {
  mocks.sync.mockResolvedValue({ ...collection, ...flags })
  await render(<ModelConfigPanel api={adminModelConfigApi} />)
  await vi.waitFor(() => button("刷新目录"))
  await click("刷新目录")
  await vi.waitFor(() => expect(mocks.toast.warning).toHaveBeenCalled())
  expect(JSON.stringify(mocks.toast.warning.mock.calls)).toContain(reason)
  expect(mocks.toast.success).not.toHaveBeenCalled()
})

it.each(["管理员", "个人"])(
  "%s模型面板显示加载失败原因并支持重试", async (scope) => {
    mocks.get.mockRejectedValueOnce(new Error("模型服务配置暂时不可用"))
    await render(scope === "管理员" ? <ModelConfigPanel /> : <PersonalModelsPanel userId="user" />)
    await vi.waitFor(() => expect(container.querySelector("[role=alert]")?.textContent).toContain("模型服务配置暂时不可用"))
    await click("重试")
    await vi.waitFor(() => expect(container.querySelector("[role=alert]")).toBeNull())
    expect(mocks.get).toHaveBeenCalledTimes(2)
  },
)

it("个人模型配置已保存时说明目录刷新失败的原因", async () => {
  mocks.createProvider.mockResolvedValue({
    ...collection,
    catalog_stale: true,
    provider_errors: { gateway: "服务未响应" },
  })
  await render(<PersonalModelsPanel userId="user" />)
  const form = container.querySelector("form")!
  form.querySelector<HTMLInputElement>('[name="base_url"]')!.value = "https://models.example.com/v1"
  form.querySelector<HTMLInputElement>('[name="model"]')!.value = "example"
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
  expect(container.querySelector("output")?.textContent).toBe("配置已保存，但模型列表刷新失败：gateway：服务未响应")
})
