// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RechargeConfigPanel } from "./RechargeConfigPanel"
import { RechargeDialog } from "./RechargeDialog"
import { createRechargeReference } from "./recharge-reference"

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  settings: vi.fn(),
  save: vi.fn(),
  test: vi.fn(),
  notify: vi.fn(),
  copy: vi.fn(),
  success: vi.fn(),
  setFeatures: vi.fn(),
}))

vi.mock("./recharge-api", () => ({
  getRechargeConfig: mocks.config,
  getRechargeSettings: mocks.settings,
  saveRechargeSettings: mocks.save,
  testRechargeWebhook: mocks.test,
  notifyRecharge: mocks.notify,
}))

vi.mock("@/agent", () => ({
  useRuntimeFeaturesStore: { getState: () => ({ setFeatures: mocks.setFeatures }) },
}))
vi.mock("@/lib/utils", () => ({ copyToClipboard: mocks.copy }))
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: vi.fn() } }))

const account = {
  available: true,
  account_name: "收款公司",
  bank_name: "示例银行",
  bank_account: "00123",
  instructions: "工作日核对到账",
}
const settings = {
  ...account,
  enabled: true,
  feishu_webhook_url: "https://open.feishu.cn/example",
  feishu_webhook_secret_configured: true,
}

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

beforeEach(() => {
  vi.resetAllMocks()
  window.localStorage.clear()
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
  vi.unstubAllGlobals()
})

async function render(child: ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{child}</QueryClientProvider>))
  await settle()
}

async function settle() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}

function button(label: string) {
  const element = [...document.querySelectorAll("button")].find((item) =>
    item.textContent === label || item.getAttribute("aria-label") === label,
  )
  expect(element).toBeDefined()
  return element!
}

function change(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

describe("对账附言", () => {
  it("去除连接符后取末四位，短编号左补零，随机段只使用指定字母", () => {
    expect(createRechargeReference("person-A12b")).toMatch(/^BA充值 A12b [ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/)
    expect(createRechargeReference("a-B")).toMatch(/^BA充值 00aB [ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/)
  })
})

describe("运营中心充值配置", () => {
  it("测试发送使用草稿，保存后更新充值入口，已保存密钥只显示提示", async () => {
    mocks.settings.mockResolvedValue(settings)
    mocks.test.mockResolvedValue({ message: "测试通知已发送" })
    mocks.save.mockResolvedValue({ ...settings, feishu_webhook_secret_configured: false })
    await render(<RechargeConfigPanel />)

    const password = document.querySelector<HTMLInputElement>("input[type=password]")!
    expect(password.value).toBe("")
    expect(password.placeholder).toBe("已设置，留空保留")
    const url = "https://open.larksuite.com/draft"
    change(document.querySelector("input[type=url]")!, url)
    await act(async () => button("发送测试通知").click())
    await settle()

    expect(mocks.test.mock.calls[0][0]).toEqual({
      feishu_webhook_url: url,
      feishu_webhook_secret: "",
      clear_feishu_webhook_secret: false,
    })
    expect(mocks.save).not.toHaveBeenCalled()
    expect(container.textContent).toContain("测试通知已发送")

    const clearLabel = [...container.querySelectorAll("label")].find((label) =>
      label.textContent?.includes("保存时清除已设置的密钥"),
    )
    const clearCheckbox = document.getElementById(clearLabel!.htmlFor) as HTMLInputElement
    act(() => clearCheckbox.click())
    await act(async () => button("保存").click())
    await settle()
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ clear_feishu_webhook_secret: true })
    expect(mocks.setFeatures).toHaveBeenCalledWith({ rechargeAvailable: true })
    expect(container.textContent).toContain("充值配置已保存")
  })
})

describe("余额充值弹窗", () => {
  it("未开放时隐藏收款信息及申报表单", async () => {
    mocks.config.mockResolvedValue({ available: false })
    await render(<RechargeDialog userId="a-B" onClose={vi.fn()} />)
    expect(document.body.textContent).toContain("暂未开放对公转账充值")
    expect(document.body.textContent).not.toContain("银行账号")
    expect(document.querySelector("form")).toBeNull()
    expect(mocks.setFeatures).toHaveBeenCalledWith({ rechargeAvailable: false })
  })

  it("复制同一条对账附言，发送失败保留输入，重试成功后关闭", async () => {
    mocks.config.mockResolvedValue(account)
    mocks.copy.mockResolvedValue(true)
    mocks.notify.mockRejectedValueOnce(new Error("飞书通知发送失败"))
      .mockResolvedValueOnce({ message: "已通知管理员" })
    const close = vi.fn()
    await render(<RechargeDialog userId="a-B" onClose={close} />)
    expect(document.body.textContent).toContain("00123")
    expect(document.body.textContent).toContain("工作日核对到账")

    await act(async () => button("复制对账附言").click())
    const reference = mocks.copy.mock.calls[0][0]
    expect(reference).toMatch(/^BA充值 00aB [ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/)
    const amount = document.querySelector<HTMLInputElement>("input[type=number]")!
    const payer = [...document.querySelectorAll<HTMLInputElement>("input")].find((field) => field.maxLength === 100)!
    change(amount, "2000.50")
    change(payer, "付款公司")
    await act(async () => button("我已完成转账，通知管理员").click())
    await settle()
    expect(document.body.textContent).toContain("飞书通知发送失败")
    expect(amount.value).toBe("2000.50")
    expect(payer.value).toBe("付款公司")
    expect(close).not.toHaveBeenCalled()

    await act(async () => button("我已完成转账，通知管理员").click())
    await settle()
    expect(mocks.notify).toHaveBeenCalledTimes(2)
    expect(mocks.notify.mock.calls.at(-1)?.[0]).toEqual({
      amount: "2000.50", payer_name: "付款公司", note: "", reference_code: reference,
    })
    expect(mocks.success).toHaveBeenCalledWith("已通知管理员")
    expect(close).toHaveBeenCalledOnce()
  })

  it("关闭重开保持同一条对账附言，提交成功后才清除", async () => {
    mocks.config.mockResolvedValue(account)
    mocks.copy.mockResolvedValue(true)
    mocks.notify.mockResolvedValue({ message: "已通知管理员" })

    await render(<RechargeDialog userId="person-A12b" onClose={vi.fn()} />)
    await act(async () => button("复制对账附言").click())
    const firstRef = mocks.copy.mock.calls[0][0]

    // 卸载并重新打开，模拟用户去网银转账后返回
    act(() => root.unmount())
    root = createRoot(container)
    await render(<RechargeDialog userId="person-A12b" onClose={vi.fn()} />)
    await act(async () => button("复制对账附言").click())
    expect(mocks.copy.mock.calls[1][0]).toBe(firstRef)

    // 提交成功后清除缓存，下次打开不再复用旧附言
    const amount = document.querySelector<HTMLInputElement>("input[type=number]")!
    const payer = [...document.querySelectorAll<HTMLInputElement>("input")].find((field) => field.maxLength === 100)!
    change(amount, "100")
    change(payer, "测试公司")
    await act(async () => button("我已完成转账，通知管理员").click())
    await settle()
    expect(window.localStorage.getItem("ba.recharge.pending_reference.person-A12b")).toBeNull()
  })
})
