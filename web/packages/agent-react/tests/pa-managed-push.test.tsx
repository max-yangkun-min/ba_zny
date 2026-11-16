import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ComponentType } from "react"

// PA owns the host's type graph; its own typecheck covers this adapter. Loading
// it dynamically keeps server/router declarations out of the SDK's API build.
const hostModule = "../../../../apps/personal-agent/tests/settings-panel-host"
const { SettingsPanelTestHost } = await vi.importActual<{ SettingsPanelTestHost: ComponentType }>(hostModule)

const { calls } = vi.hoisted(() => ({ calls: {
  tokens: vi.fn(), create: vi.fn(), rotate: vi.fn(), toggle: vi.fn(), remove: vi.fn(), request: vi.fn(),
  connectors: vi.fn(), connector: vi.fn(), authorization: vi.fn(), authorize: vi.fn(),
} }))
vi.mock("../../../../apps/personal-agent/web/api", () => ({
  api: {
    pushTokens: { query: calls.tokens }, createPushToken: { mutate: calls.create }, rotatePushToken: { mutate: calls.rotate }, setPushTokenEnabled: { mutate: calls.toggle }, deletePushToken: { mutate: calls.remove },
    connectors: { query: calls.connectors }, connector: { query: calls.connector }, connectorDeviceAuthorization: { query: calls.authorization }, authorizeDeviceConnector: { mutate: calls.authorize },
  },
  time: (value: string) => value, request: calls.request,
}))
// These cases exercise developer-only push settings; main now hides them by default.
vi.mock("../../../../apps/personal-agent/web/developer-mode", () => ({
  useDeveloperMode: () => ({ enabled: true }), DeveloperModeSettings: () => null,
}))
vi.mock("../../../../apps/personal-agent/web/ProactiveSettings", () => ({ ProactiveSettings: () => null }))
vi.mock("../../../../apps/personal-agent/web/ModelSettings", () => ({ ModelSettings: () => null }))
vi.mock("../../../../apps/personal-agent/web/Browser", () => ({ BrowserPanel: () => null }))

const token = { id: "managed-token", label: "飞书机器人", enabled: false, lastUsedAt: null, createdAt: "2026-10-27", url: "https://pa.example/api/push/private-managed-token", managed: true, source: "connector", connector_name: "connector.builtin.feishu", connection_id: "connection", managed_state: "enabled" }
const open = async (name: string) => {
  const button = await screen.findByRole("button", { name })
  await act(async () => { fireEvent.click(button) })
}
const push = async (title = "飞书") => { render(<SettingsPanelTestHost />); await open("推送接口"); await screen.findByText(title, { selector: ".push-row-text strong" }) }

beforeEach(() => {
  vi.clearAllMocks()
  calls.tokens.mockResolvedValue({ tokens: [token] })
  calls.create.mockResolvedValue({ id: "manual-new" })
  calls.rotate.mockResolvedValue({})
  calls.toggle.mockResolvedValue({})
  calls.remove.mockResolvedValue({})
  calls.request.mockResolvedValue({ stored: 1, duplicates: 0, skipped: 0 })
  calls.connectors.mockResolvedValue({ connectors: [{ name: "connector.builtin.feishu", display_name: "飞书", available: true, source: "builtin", description: "飞书工作能力", operations: 0, connection: { status: "connected", account_label: "飞书账号", verified_at: "" } }] })
  calls.connector.mockResolvedValue({ name: "connector.builtin.feishu", deviceAuthorization: true, config: { state: "ready", schema: null, values: {}, write_only: [], revision: "1" }, connection: { status: "connected" } })
  calls.authorization.mockResolvedValue({ phase: "ready", connected: true, enabled: true, app_id: "app", connection_id: "connection", capabilities: [], selected_capabilities: [], subscription_state: "enabled", user_authorized: false, delivery_bound: true })
})

describe("PA connector-owned push addresses", () => {
  it.each([["enabled", "推送中"], ["paused", "已暂停"], ["not_bound", "尚未接入"], ["disconnected", "已断开"], ["unverified", "待核验"], [undefined, "待核验"]])("displays backend state %s and only offers connector management", async (state, label) => {
    calls.tokens.mockResolvedValue({ tokens: [{ ...token, managed_state: state }] })
    await push()
    expect(screen.getByText(`飞书连接器 · ${label}`)).toBeTruthy()
    const row = screen.getByText("飞书", { selector: ".push-row-text strong" }).closest(".push-row-group") as HTMLElement
    expect(within(row).getAllByRole("button").map(button => button.textContent)).toEqual(["前往连接器管理"])
    expect(row.textContent).not.toContain("private-managed-token")
    expect(within(row).queryByRole("button", { name: "查看" })).toBeNull()
    expect(calls.rotate).not.toHaveBeenCalled()
    expect(calls.toggle).not.toHaveBeenCalled()
    expect(calls.remove).not.toHaveBeenCalled()
  })

  it("opens the actual Feishu management page and allows returning to the connector list", async () => {
    await push(); await open("前往连接器管理")
    await screen.findByRole("heading", { name: "飞书" })
    expect(calls.connector).toHaveBeenCalledWith({ name: "connector.builtin.feishu" }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    fireEvent.mouseDown(screen.getByRole("tab", { name: "消息推送" }), { button: 0, ctrlKey: false })
    expect(screen.getByRole("switch", { name: "向助手推送" }).getAttribute("aria-checked")).toBe("true")
    expect(calls.authorize).not.toHaveBeenCalled()
    const back = document.querySelector<HTMLButtonElement>(".settings-back")!
    await act(async () => { fireEvent.click(back) })
    expect(screen.queryByRole("tab", { name: "消息推送" })).toBeNull()
    expect(screen.getByRole("button", { name: /飞书 飞书工作能力/ })).toBeTruthy()
  })

  it("sends a disconnected managed item to the Feishu connection entry without creating an app", async () => {
    calls.tokens.mockResolvedValue({ tokens: [{ ...token, managed_state: "disconnected" }] })
    calls.authorization.mockResolvedValue({ phase: "disconnected", connected: false, enabled: false, capabilities: [], selected_capabilities: [], user_authorized: false, delivery_bound: false })
    await push(); await open("前往连接器管理")
    await screen.findByRole("button", { name: "连接飞书" })
    expect(calls.authorize).not.toHaveBeenCalled()
  })

  it("preserves reveal, test, toggle, rotate and delete for a user-created address with the same label", async () => {
    calls.tokens.mockResolvedValue({ tokens: [{ ...token, id: "manual-token", managed: false, source: "user", connector_name: undefined, managed_state: undefined, url: "https://pa.example/api/push/manual-token" }] })
    await push("飞书机器人")
    expect(screen.queryByText(/飞书连接器/)).toBeNull()
    expect(screen.queryByRole("button", { name: "前往连接器管理" })).toBeNull()
    await open("查看")
    expect(screen.getByText("https://pa.example/api/push/manual-token")).toBeTruthy()
    await open("试一下"); await open("发送测试事件")
    await waitFor(() => expect(calls.request).toHaveBeenCalledWith("/api/push/manual-token", expect.objectContaining({ method: "POST" })))
    await open("启用")
    await waitFor(() => expect(calls.toggle).toHaveBeenCalledWith({ tokenId: "manual-token", enabled: true }))
    await open("重置")
    await waitFor(() => expect(calls.rotate).toHaveBeenCalledWith({ tokenId: "manual-token" }))
    await open("删除 飞书机器人")
    expect(screen.getByText("确认删除？")).toBeTruthy()
    await open("删除 飞书机器人")
    await waitFor(() => expect(calls.remove).toHaveBeenCalledWith({ tokenId: "manual-token" }))
  })
})

it.each([["qq-mail","QQ 邮箱"],["netease-mail","网易邮箱"]])("PA 的 %s 推送地址进入对应邮箱连接卡片",async(slug,label)=>{
 const name=`connector.builtin.${slug}`
 calls.tokens.mockResolvedValue({tokens:[{...token,label:`${label}通知`,connector_name:name}]})
 calls.connectors.mockResolvedValue({connectors:[{name,display_name:label,available:true,source:"builtin",description:"托管邮箱",operations:11,connection:{status:"connected",account_label:"邮箱",verified_at:""}}]})
 calls.connector.mockResolvedValue({name,managedAuthorization:true,deviceAuthorization:false,config:{state:"not_required",schema:null,values:{},write_only:[],revision:null},connection:{status:"connected"}})
 calls.authorization.mockResolvedValue({provider:slug,phase:"connected",connection_id:"mail-1",connected:true,enabled:true,user_authorized:false,delivery_bound:true,subscription_state:"paused"})
 render(<SettingsPanelTestHost />);await open("推送接口")
 await screen.findByText(`${label} · 推送中`)
 await open("前往连接器管理")
 await screen.findByRole("heading",{name:label})
 fireEvent.mouseDown(screen.getByRole("tab",{name:"新邮件推送"}),{button:0,ctrlKey:false})
 expect(screen.queryByRole("link")).toBeNull()
 expect(calls.authorization).toHaveBeenCalledWith({name}, expect.objectContaining({ signal: expect.any(AbortSignal) }))
 expect(calls.authorize).not.toHaveBeenCalled()
 expect(screen.getByRole("button",{name:"恢复推送"})).toBeTruthy()
})
