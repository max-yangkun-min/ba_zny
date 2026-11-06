import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import type { ComponentType } from "react"

const hostModule = "../../../../apps/personal-agent/tests/connector-card-host"
const { ConnectorCardTestHost, ConnectorSettingsTestHost } = await vi.importActual<{ ConnectorCardTestHost: ComponentType<{ name: string; label: string }>; ConnectorSettingsTestHost: ComponentType<{name:string}> }>(hostModule)
const { calls } = vi.hoisted(() => ({ calls: { card: vi.fn(), catalog: vi.fn(), connector: vi.fn(), authorization: vi.fn(), authorize: vi.fn(), complete: vi.fn() } }))
vi.mock("../../../../apps/personal-agent/web/api", () => ({ api: {
  connectorCard: { query: calls.card }, connectors: { query: calls.catalog }, connector: { query: calls.connector }, connectorDeviceAuthorization: { query: calls.authorization }, authorizeDeviceConnector: { mutate: calls.authorize }, completeConnectorCard: { mutate: calls.complete },
} }))
vi.mock("../../../../apps/personal-agent/web/Browser", () => ({ BrowserPanel: () => null }))
beforeEach(() => { vi.clearAllMocks() })

it.each([["qq-mail", "QQ 邮箱"], ["netease-mail", "网易邮箱"]])("PA %s 对话卡片直接填写凭据，提交绑定卡片并在成功后继续任务", async (slug, label) => {
  const name = `connector.builtin.${slug}`
  let connected = false
  calls.card.mockImplementation(async () => ({ name, label, completed: false, status: connected ? "connected" : "disconnected", ready: connected, authorizationRequired: false, capabilities: [] }))
  calls.connector.mockResolvedValue({ name, managedAuthorization: true, deviceAuthorization: false, config: { state: "not_required", schema: null, values: {}, write_only: [], revision: null }, connection: { status: "disconnected" } })
  calls.authorization.mockResolvedValue({ provider: slug, phase: "disconnected", enabled: false, connected: false, user_authorized: false, delivery_bound: false })
  calls.authorize.mockImplementation(async ({ action }) => { connected = true; return { provider: slug, connection_id: "mail-new", phase: "connected", enabled: true, connected: true, label: slug === "qq-mail" ? "alice@qq.com" : "alice@163.com", user_authorized: false, delivery_bound: action === "bind" } })
  calls.complete.mockResolvedValue({ completed: true })
  render(<ConnectorCardTestHost name={name} label={label} />)
  await waitFor(() => expect((screen.getByRole("button", { name: "连接账号" }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole("button", { name: "连接账号" }))
  const input = await screen.findByLabelText("邮箱地址")
  const email = slug === "qq-mail" ? "alice@qq.com" : "alice@163.com"
  fireEvent.change(input, { target: { value: email } })
  fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "card-private-code" } })
  fireEvent.click(screen.getByRole("button", { name: "连接邮箱" }))
  await waitFor(() => expect(calls.authorize).toHaveBeenNthCalledWith(1, { name, messageId: "mail-card-message", action: "credentials", email, authorization_code: "card-private-code" }))
  await waitFor(() => expect(calls.authorize).toHaveBeenNthCalledWith(2, { name, messageId: "mail-card-message", action: "bind", expected_connection_id: "mail-new" }))
  await waitFor(() => expect(calls.complete).toHaveBeenCalledWith({ messageId: "mail-card-message" }))
})

it("PA 对话中接入失败时保留邮箱成功状态和重试入口，重试成功才继续任务", async () => {
  const name = "connector.builtin.qq-mail"
  const connected = { provider: "qq-mail", connection_id: "mail-new", phase: "connected", enabled: true, connected: true, label: "alice@qq.com", delivery_bound: false }
  calls.card.mockResolvedValue({ name, completed: false, status: "disconnected", ready: false, capabilities: [] })
  calls.connector.mockResolvedValue({ name, managedAuthorization: true, connection: { status: "disconnected" } })
  calls.authorization.mockResolvedValue({ ...connected, connected: false, enabled: false })
  calls.authorize.mockResolvedValueOnce(connected).mockRejectedValueOnce(new Error("暂不可用")).mockResolvedValueOnce({ ...connected, delivery_bound: true })
  calls.complete.mockResolvedValue({ completed: true })
  render(<ConnectorCardTestHost name={name} label="QQ 邮箱" />)
  await waitFor(() => expect((screen.getByRole("button", { name: "连接账号" }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole("button", { name: "连接账号" }))
  fireEvent.change(await screen.findByLabelText("邮箱地址"), { target: { value: "alice@qq.com" } })
  fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "card-private-code" } })
  fireEvent.click(screen.getByRole("button", { name: "连接邮箱" }))
  expect((await screen.findByRole("alert")).textContent).toContain("邮箱已连接，接入助手消息未完成")
  expect(screen.getByText("alice@qq.com")).toBeTruthy()
  expect(calls.complete).not.toHaveBeenCalled()
  calls.card.mockResolvedValue({ name, completed: false, status: "connected", ready: true, capabilities: [] })
  fireEvent.click(screen.getByRole("button", { name: "接入助手消息" }))
  await waitFor(() => expect(calls.complete).toHaveBeenCalledWith({ messageId: "mail-card-message" }))
})

it.each(["qq-mail", "netease-mail"])("PA 设置页 %s 连接成功自动接入，状态刷新后显示推送操作", async slug => {
  const name = `connector.builtin.${slug}`
  calls.catalog.mockResolvedValue({ connectors: [{ name, display_name: "邮箱", source: "builtin", available: true, connection: { status: "disconnected" } }] })
  calls.connector.mockResolvedValue({ name, managedAuthorization: true, connection: { status: "disconnected" } })
  calls.authorization.mockResolvedValue({ provider: slug, connected: false, enabled: false, delivery_bound: false })
  calls.authorize.mockImplementation(async ({ action }) => ({ provider: slug, connection_id: "mail-settings", connected: true, enabled: true, label: "alice@example.test", delivery_bound: action === "bind" }))
  render(<ConnectorSettingsTestHost name={name} />)
  fireEvent.change(await screen.findByLabelText("邮箱地址"), { target: { value: "alice@example.test" } })
  fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "settings-private-code" } })
  fireEvent.click(screen.getByRole("button", { name: "连接邮箱" }))
  await waitFor(() => expect(calls.authorize).toHaveBeenNthCalledWith(2, { name, action: "bind", expected_connection_id: "mail-settings" }))
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "新邮件推送" }), { button: 0, ctrlKey: false })
  expect(await screen.findByRole("button", { name: "暂停推送" })).toBeTruthy()
})
