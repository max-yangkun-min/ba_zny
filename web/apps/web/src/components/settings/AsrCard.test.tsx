// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const asrApi = vi.hoisted(() => ({
  getAsrSettings: vi.fn(),
  updateAsrSettings: vi.fn(),
}))
const runtimeFeatures = vi.hoisted(() => ({ setFeatures: vi.fn() }))

vi.mock("@/agent/api/asr", () => asrApi)
vi.mock("@/agent/stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: { getState: () => runtimeFeatures },
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
// Radix Select 在 jsdom 里点不开（依赖指针捕获与布局），这里换成原生 select 驱动同一个
// onValueChange，测的是卡片自己的表单逻辑。
vi.mock("./OptionSelect", () => ({
  OptionSelect: ({
    value,
    options,
    onValueChange,
  }: {
    value: string
    options: Array<{ value: string; label: string }>
    onValueChange: (value: string) => void
  }) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}))

import { AsrCard } from "./AsrCard"

const VOLCENGINE_SETTINGS = {
  enabled: true,
  provider: "volcengine" as const,
  api_key_preview: "******-key",
  source: "saved" as const,
  base_url: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel",
  model: "qwen3-asr",
  language: "zh",
  api_mode: "audio_transcriptions" as const,
  stream: true,
  resource_id: "volc.seedasr.sauc.duration",
}

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderCard() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AsrCard />
      </QueryClientProvider>,
    )
    await Promise.resolve()
  })
  await settle()
  await settle()
}

function clickButton(text: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === text,
  )
  if (!button) throw new Error(`button not found: ${text}`)
  act(() => button.click())
}

function selectOption(label: string, value: string) {
  const select = Array.from(container.querySelectorAll("select")).find(
    (item) => item.parentElement?.textContent?.includes(label),
  )
  if (!select) throw new Error(`select not found: ${label}`)
  act(() => {
    select.value = value
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  asrApi.getAsrSettings.mockReset()
  asrApi.updateAsrSettings.mockReset()
  runtimeFeatures.setFeatures.mockReset()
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

describe("管理员语音输入配置", () => {
  it("豆包配置只展示有效字段，关闭时不回传脱敏服务地址", async () => {
    asrApi.getAsrSettings.mockResolvedValue(VOLCENGINE_SETTINGS)
    asrApi.updateAsrSettings.mockResolvedValue({ ...VOLCENGINE_SETTINGS, enabled: false })

    await renderCard()

    expect(container.textContent).toContain("豆包 Seed-ASR")
    expect(container.textContent).toContain("服务方案")
    expect(container.textContent).not.toContain("识别模型")
    expect(container.textContent).not.toContain("识别语言")

    clickButton("关闭语音输入")
    await settle()

    expect(asrApi.updateAsrSettings).toHaveBeenCalledTimes(1)
    const payload = asrApi.updateAsrSettings.mock.calls[0]?.[0]
    expect(payload).toMatchObject({ provider: "volcengine", api_key: "" })
    expect(payload).not.toHaveProperty("base_url")
  })

  it("Qwen 配置显示上游识别选项且中文无乱码", async () => {
    asrApi.getAsrSettings.mockResolvedValue({
      ...VOLCENGINE_SETTINGS,
      provider: "qwen",
      base_url: "https://qwen.example/v1",
      model: "qwen3-asr-private",
    })

    await renderCard()

    expect(container.textContent).toContain("识别模型")
    expect(container.textContent).toContain("识别语言")
    expect(container.textContent).toContain("实时显示识别结果")
    expect(container.textContent).not.toContain("服务方案")
    expect(container.textContent).not.toMatch(/�|锛|鏄|鐨|閰|缃/)
  })

  it("切换服务时不沿用另一家的服务地址", async () => {
    asrApi.getAsrSettings.mockResolvedValue(VOLCENGINE_SETTINGS)
    asrApi.updateAsrSettings.mockResolvedValue({
      ...VOLCENGINE_SETTINGS,
      enabled: false,
      provider: "qwen",
      base_url: "",
    })

    await renderCard()
    selectOption("语音服务", "qwen")
    clickButton("保存")
    await settle()

    expect(asrApi.updateAsrSettings).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "qwen", api_key: "", base_url: "" }),
    )
  })
})
