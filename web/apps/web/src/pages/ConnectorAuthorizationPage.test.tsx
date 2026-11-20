// @vitest-environment jsdom
import { BladeApiError } from "@blade-hq/agent-client"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ start: vi.fn(), read: vi.fn(), connect: vi.fn(), navigate: vi.fn(), release: vi.fn(), resume: vi.fn() }))
vi.mock("@/agent", () => ({ useBladeClient: () => ({ connectors: { startBrowserAuthorization: mocks.start, read: mocks.read, connect: mocks.connect } }) }))
vi.mock("wouter", () => ({ useParams: () => ({ name: "crm" }), useLocation: () => ["/connector-auth/crm", mocks.navigate] }))
vi.mock("@/components/browser/BrowserMirror", () => ({ BrowserMirror: ({ onControlReady }: { onControlReady: (control: unknown) => void }) => { onControlReady({ release: mocks.release, resume: mocks.resume }); return <div>业务登录页面</div> } }))
import { ConnectorAuthorizationPage } from "./ConnectorAuthorizationPage"

let root: Root
let container: HTMLDivElement
async function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find((element) => element.textContent === label)
  expect(button).toBeTruthy()
  await act(async () => button?.click())
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.clearAllMocks()
  window.history.replaceState(null, "", "/connector-auth/crm")
  mocks.start.mockResolvedValue({ session_id: "login-session", view: { connection: { status: "disconnected", revision: 0 }, display_name: "客户系统", config: { revision: 3, state: "not_required", schema: { type: "object", properties: {} }, values: {}, write_only: [], errors: [], auth_status: "ready", global_ready: true } } })
  mocks.read.mockResolvedValue({ connection: { status: "disconnected" }, config: { revision: 3, state: "not_required", schema: { type: "object", properties: {} }, values: {}, write_only: [], errors: [], auth_status: "ready", global_ready: true } })
  mocks.connect.mockResolvedValue({ connection: { status: "connected" } })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<ConnectorAuthorizationPage />))
  await vi.waitFor(() => expect([...container.querySelectorAll("button")].some(button => button.textContent === "我已完成登录")).toBe(true))
  vi.useFakeTimers()
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe("浏览器连接登录返回", () => {
  it("浮层登录成功后通知父窗口关闭，也支持立即返回", async () => {
    await act(async () => root.unmount())
    const postMessage = vi.fn()
    vi.stubGlobal("parent", { postMessage })
    window.history.replaceState(null, "", "/connector-auth/crm?embedded=1")
    root = createRoot(container)
    await act(async () => root.render(<ConnectorAuthorizationPage />))
    await click("我已完成登录")
    expect(container.textContent).toContain("5 秒后自动关闭此窗口")
    await click("立即返回")
    expect(postMessage).toHaveBeenCalledWith({ type: "blade:connector-auth-close" }, window.location.origin)
    postMessage.mockClear()
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(postMessage).toHaveBeenCalledWith({ type: "blade:connector-auth-close" }, window.location.origin)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
  it("验证成功后倒计时五秒返回，关闭浏览器画面", async () => {
    await click("我已完成登录")
    expect(mocks.release).toHaveBeenCalled()
    expect(mocks.connect).toHaveBeenCalledWith("crm", { expected_revision: 3, set: [], remove: [], session_id: "login-session" })
    expect(container.textContent).toContain("5 秒后返回连接器")
    expect(container.textContent).not.toContain("业务登录页面")
    await act(async () => { vi.advanceTimersByTime(4000) })
    expect(container.textContent).toContain("1 秒后")
    expect(mocks.navigate).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(mocks.navigate).toHaveBeenCalledWith("/connectors")
  })
  it("网页登录同时提交所需的个人配置", async () => {
    await act(async () => root.unmount())
    mocks.start.mockResolvedValueOnce({ session_id: "login-session", view: { connection: { status: "disconnected", revision: 0 }, config: { revision: 3, state: "required", schema: { type: "object", properties: { tenant: { type: "string", title: "租户" } }, required: ["tenant"] }, values: {}, write_only: [], errors: [], auth_status: "ready", global_ready: true } } })
    root=createRoot(container)
    await act(async()=>root.render(<ConnectorAuthorizationPage />))
    const input=container.querySelector("input")!
    expect(input).toBeTruthy()
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,"example-tenant")
      input.dispatchEvent(new Event("input",{bubbles:true}))
    })
    await click("我已完成登录")
    expect(mocks.connect).toHaveBeenCalledWith("crm",{expected_revision:3,set:[{path:"/tenant",value:"example-tenant"}],remove:[],session_id:"login-session"})
  })
  it("无配置声明的浏览器连接器仍可确认登录", async () => {
    await act(async () => root.unmount())
    mocks.start.mockResolvedValueOnce({ session_id: "login-session", view: { connection: { status: "disconnected", revision: 0 }, config: { revision: null, state: "not_required", schema: null, values: {}, write_only: [], errors: [], auth_status: "ready", global_ready: true } } })
    root = createRoot(container)
    await act(async () => root.render(<ConnectorAuthorizationPage />))
    await click("我已完成登录")
    expect(mocks.connect).toHaveBeenCalledWith("crm", { expected_revision: null, set: [], remove: [], session_id: "login-session" })
    expect(container.textContent).toContain("连接成功")
  })
  it("响应丢失时提示核对账号，不把其他已连接状态当成本次成功", async () => {
    mocks.connect.mockRejectedValueOnce(new Error("response lost"))
    mocks.read.mockResolvedValueOnce({ connection: { status: "connected", revision: 2 }, config: {} })
    await click("我已完成登录")
    expect(container.textContent).not.toContain("连接成功")
    expect(container.textContent).toContain("本次提交结果未确认")
    expect(mocks.resume).toHaveBeenCalled()
  })
  it.each([5,7])("重新连接被拒时不把其他已连接版本 %s 误报成本次成功", async (revision) => {
    await act(async () => root.unmount())
    const config = { revision: 3, state: "not_required", schema: { type: "object", properties: {} }, values: {}, write_only: [], errors: [], auth_status: "ready", global_ready: true }
    mocks.start.mockResolvedValueOnce({ session_id: "login-session", view: { connection: { status: "connected", revision: 5 }, config } })
    mocks.connect.mockRejectedValueOnce(new BladeApiError(new Response(null,{status:422}),"配置无效"))
    mocks.read.mockResolvedValueOnce({ connection: { status: "connected", revision }, config })
    root=createRoot(container)
    await act(async()=>root.render(<ConnectorAuthorizationPage />))
    await click("我已完成登录")
    expect(container.textContent).not.toContain("连接成功")
    expect(container.textContent).toContain("配置无效")
    expect(mocks.resume).toHaveBeenCalled()
  })
  it("验证失败保留页面且不倒计时，仍可通过按钮返回", async () => {
    mocks.connect.mockRejectedValueOnce(new Error("尚未登录"))
    await click("我已完成登录")
    expect(mocks.resume).toHaveBeenCalled()
    expect(container.textContent).toContain("业务登录页面")
    await act(async () => { vi.advanceTimersByTime(6000) })
    expect(mocks.navigate).not.toHaveBeenCalled()
    await click("返回连接器")
    expect(mocks.navigate).toHaveBeenCalledWith("/connectors")
    expect(container.querySelector("a")).toBeNull()
  })
})
