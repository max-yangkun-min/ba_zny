import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ConnectorAuthorization, ConnectorAuthorizationAction, ConnectorAuthorizationOptions, ConnectorCapability } from "@blade-hq/agent-client"
import { OverlayRootProvider } from "@blade-hq/ui/lib/overlay-container"
import { DeviceConnection } from "../src/components/DeviceConnection"
import { defaultCapabilities, FeishuCapabilitySelection } from "../src/components/FeishuCapabilitySelection"

const capability = (id: string, name: string, patch: Partial<ConnectorCapability> = {}): ConnectorCapability => ({
  id, name, status: "available", identity: "bot", scopes: [], description: `${name}的说明`, limitations: [],
  category: "messages", category_name: "消息与群组", executable: true, approval: "exempt", ...patch,
})
const bot = capability("bot_send", "机器人发送")
const receive = capability("bot_receive_p2p", "接收机器人私聊")
const user = capability("user_read_group", "读取本人群聊", { identity: "user", status: "user_auth_required", approval: "unknown" })
const view = (patch: Partial<ConnectorAuthorization> = {}): ConnectorAuthorization => ({
  phase: "ready", app_id: "app", connection_id: "connection", connected: true, enabled: true,
  user_authorized: false, delivery_bound: false, subscription_state: "not_bound",
  capabilities: [bot, receive, { ...user, approval: "exempt" }], selected_capabilities: [bot.id, receive.id, user.id], ...patch,
})
const open = async (name: string) => { const element = await screen.findByRole("button", { name }); await act(async () => { fireEvent.click(element) }) }
const tab = (name: RegExp) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false })
const disconnected = (patch: Partial<ConnectorAuthorization> = {}): ConnectorAuthorization => ({
  phase: "disconnected", connected: false, enabled: false, user_authorized: false, delivery_bound: false,
  capabilities: [], selected_capabilities: [], ...patch,
})

describe("removing a managed Feishu connection", () => {
  it("keeps the confirmation in the host overlay root when embedded in Shadow DOM", async () => {
    const host = document.createElement("div")
    document.body.append(host)
    const shadow = host.attachShadow({ mode: "open" })
    const surface = document.createElement("div")
    const overlay = document.createElement("div")
    shadow.append(surface, overlay)
    const perform = vi.fn(async () => disconnected())
    const rendered = render(<OverlayRootProvider value={overlay}><DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} /></OverlayRootProvider>, { container: surface })
    try {
      const manage = await within(surface).findByRole("button", { name: "管理连接" })
      await act(async () => { fireEvent.click(manage) })
      await act(async () => { fireEvent.click(within(surface).getByRole("button", { name: "移除连接并重新连接" })) })
      expect(within(overlay).getByRole("alertdialog", { name: "确认移除当前飞书连接？" })).toBeTruthy()
      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
      await act(async () => { fireEvent.click(within(overlay).getByRole("button", { name: "取消" })) })
      expect(within(overlay).queryByRole("alertdialog")).toBeNull()
      expect(perform).not.toHaveBeenCalled()
    } finally { rendered.unmount(); host.remove() }
  })
  it("explains shared impact and cancels without making a removal request", async () => {
    const perform = vi.fn(async () => disconnected())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} />)
    await open("管理连接"); await open("移除连接并重新连接")
    const confirmation = screen.getByRole("alertdialog", { name: "确认移除当前飞书连接？" })
    expect(confirmation.textContent).toContain("其他依赖此连接的助手也会受影响")
    expect(confirmation.textContent).toContain("历史消息与排查日志会保留")
    expect(confirmation.textContent).toContain("飞书后台应用不会删除")
    await open("取消")
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(screen.getByRole("heading", { name: "管理飞书连接" })).toBeTruthy()
    expect(perform).not.toHaveBeenCalled()
  })
  it("clears the old identity, diagnostics and selections, then waits for an explicit new app action", async () => {
    const old = view({ label: "旧应用账号", trace_id: "old-trace", steps: [{ id: "old-step", state: "succeeded", message: "旧授权步骤", at: 1 }] })
    const fresh = capability("new_work", "新的工作能力", { category: "docs", category_name: "文档" })
    const catalog = disconnected({ capabilities: [fresh] })
    const read = vi.fn(async () => old)
    const perform = vi.fn(async (action: string) => action === "remove" ? catalog : disconnected({ phase: "app", connection_id: "new-connection", authorization_url: "https://open.feishu.cn/page/cli?user_code=new-public-code" }))
    const onChanged = vi.fn(async () => {})
    render(<DeviceConnection read={read} act={perform} diagnostics={async () => ({ connection: old, audit_events: [{ id: "old-event", message: "旧排查记录" }] })} onChanged={onChanged} bindDelivery />)
    await open("遇到问题？"); await open("读取排查记录")
    expect(screen.getByText("旧排查记录")).toBeTruthy()
    await open("返回飞书"); await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接")
    expect(perform).toHaveBeenCalledExactlyOnceWith("remove", { expected_connection_id: "connection" })
    expect(read).toHaveBeenCalledOnce()
    expect(onChanged).toHaveBeenCalledOnce()
    expect(screen.getByRole("heading", { name: "选择飞书工作能力" })).toBeTruthy()
    expect(screen.getByText(/已选 1 项操作/)).toBeTruthy()
    expect(screen.queryByText("旧应用账号")).toBeNull()
    expect(screen.queryByRole("button", { name: "移除连接并重新连接" })).toBeNull()
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
    await open("遇到问题？")
    expect(screen.queryByText("旧排查记录")).toBeNull()
    expect(screen.queryByText(/old-trace|旧授权步骤/)).toBeNull()
    expect(screen.getByText("连接编号：尚未创建")).toBeTruthy()
    await open("返回飞书"); await open("连接飞书")
    expect(perform.mock.calls).toEqual([["remove", { expected_connection_id: "connection" }], ["app", { capabilities: [fresh.id] }]])
    expect(screen.getByRole("link", { name: "打开飞书授权页面" }).getAttribute("href")).toContain("new-public-code")
  })
  it.each(["network", "structured"])("keeps the existing connection on a %s failure and permits retry", async failure => {
    let failed = true
    const old = view({ label: "原连接账号" })
    const perform = vi.fn(async () => {
      if (!failed) return disconnected()
      if (failure === "network") throw new Error("network")
      return { ...old, error: { code: "REMOVE_FAILED", message: "连接移除失败，请重试", retryable: true, trace_id: "remove-failure" } }
    })
    render(<DeviceConnection read={async () => old} act={perform} onChanged={async () => {}} />)
    await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接")
    expect(screen.getByRole("alert").textContent).toMatch(/移除.*失败|移除连接未完成/)
    expect(screen.getByRole("heading", { name: "管理飞书连接" })).toBeTruthy()
    expect(screen.getByText("原连接账号")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "连接飞书" })).toBeNull()
    failed = false
    await open("移除连接并重新连接"); await open("确认移除连接")
    expect(screen.getByRole("button", { name: "连接飞书" })).toBeTruthy()
    expect(perform.mock.calls).toEqual([["remove", { expected_connection_id: "connection" }], ["remove", { expected_connection_id: "connection" }]])
  })
  it("never restores the removed connection when the fresh catalog is unavailable, and permits empty-catalog app association", async () => {
    const read = vi.fn().mockResolvedValueOnce(view({ label: "已移除账号" })).mockRejectedValueOnce(new Error("catalog unavailable"))
    const perform = vi.fn(async (action: string) => action === "remove" ? disconnected({ catalog_unavailable: true }) : disconnected({ phase: "app", authorization_url: "https://open.feishu.cn/page/cli?user_code=fresh" }))
    render(<DeviceConnection read={read} act={perform} onChanged={async () => {}} />)
    await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接")
    expect(screen.getByText(/旧连接已移除，能力目录暂时无法读取/)).toBeTruthy()
    expect(read).toHaveBeenCalledOnce()
    await open("重新读取工作能力")
    expect(screen.getByRole("alert").textContent).toContain("读取连接状态失败")
    expect(screen.queryByText("已移除账号")).toBeNull()
    expect(screen.queryByRole("button", { name: "管理连接" })).toBeNull()
    await open("连接飞书")
    expect(perform.mock.calls).toEqual([["remove", { expected_connection_id: "connection" }], ["app", { capabilities: [] }]])
    expect(screen.getByTitle("飞书授权二维码")).toBeTruthy()
  })
  it("uses a recovered fresh catalog instead of the removed selection", async () => {
    const fresh = capability("docs_new", "新的文档权限")
    const read = vi.fn().mockResolvedValueOnce(view()).mockResolvedValueOnce(disconnected({ capabilities: [fresh] }))
    const perform = vi.fn(async () => disconnected({ catalog_unavailable: true }))
    render(<DeviceConnection read={read} act={perform} onChanged={async () => {}} />)
    await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接"); await open("重新读取工作能力")
    expect(screen.getByText(/已选 1 项操作/)).toBeTruthy()
    expect(screen.getByRole("checkbox", { name: "新的文档权限" }).getAttribute("aria-checked")).toBe("true")
    expect(screen.queryByRole("button", { name: "重新读取工作能力" })).toBeNull()
  })
  it("does not offer removal without a connection ID", async () => {
    render(<DeviceConnection read={async () => view({ connection_id: undefined })} act={async () => view()} onChanged={async () => {}} />)
    await open("管理连接")
    expect(screen.queryByRole("button", { name: "移除连接并重新连接" })).toBeNull()
  })
  it("keeps disabling and pausing independent from removal", async () => {
    let current = view({ subscription_state: "enabled" })
    const disable = vi.fn(async () => { current = { ...current, enabled: false } })
    const perform = vi.fn(async () => { current = { ...current, subscription_state: "paused" }; return current })
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} onDisable={disable} />)
    await open("管理连接"); await open("停用此助手连接"); await open("暂停向助手推送")
    expect(disable).toHaveBeenCalledOnce()
    expect(perform).toHaveBeenCalledExactlyOnceWith("pause", {})
    expect(screen.getByRole("button", { name: "重新启用" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "恢复向助手推送" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "移除连接并重新连接" })).toBeTruthy()
  })
})

describe("durable initial activation", () => {
  const ids = [bot.id, receive.id]
  const pending = (patch: Partial<ConnectorAuthorization> = {}) => view({ connection_id: "new-connection", app_id: "new-app", enabled: false, activation_pending: true, capabilities: [bot, receive], selected_capabilities: ids, ...patch })

  it.each([false, true])("enables and binds a replacement connection, including after an app-registration remount (%s)", async remount => {
    let current = view({ enabled: false, activation_pending: false, subscription_state: "paused" })
    const perform = vi.fn(async (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => {
      if (action === "remove") current = disconnected({ capabilities: [bot, receive], activation_pending: false })
      if (action === "app") current = pending({ phase: "app", app_id: undefined, connected: false, authorization_url: "https://open.feishu.cn/page/cli?user_code=new-public" })
      if (action === "poll") current = pending({ phase: "app_ready" })
      if (action === "authorize") current = { ...current, phase: "ready" }
      if (action === "finish") current = { ...current, enabled: options?.enable, activation_pending: false }
      if (action === "bind") current = { ...current, subscription_state: "enabled", delivery_bound: true }
      return current
    })
    const props = { read: async () => current, act: perform, onChanged: async () => {}, bindDelivery: true }
    let component = render(<DeviceConnection {...props} />)
    await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接"); await open("连接飞书"); await open("我已完成授权")
    if (remount) {
      component.unmount(); component = render(<DeviceConnection {...props} />)
      await screen.findByText("连接尚未完成")
      expect(screen.getByText("完成授权后即可开始使用")).toBeTruthy()
      expect(screen.queryByText(/已在此助手中停用/)).toBeNull()
      await open("添加能力")
    }
    expect(perform.mock.calls.some(([action]) => action === "finish")).toBe(false)
    await open("授权并启用")
    expect(perform).toHaveBeenCalledWith("finish", { capabilities: ids, enable: true })
    expect(perform.mock.calls.at(-1)).toEqual(["bind"])
    expect(perform.mock.calls.some(([action]) => action === "resume")).toBe(false)
    expect(current.enabled).toBe(true)
    expect(current.subscription_state).toBe("enabled")
    component.unmount()
  })

  it.each(["user", "permissions", "verifying"] as const)("restores pending first activation when reopening %s", async phase => {
    let current = pending(phase === "verifying" ? { current_step: { id: "identity", action: "poll", state: "verifying", message: "正在核验", at: 1 } } : { phase, authorization_url: "https://accounts.feishu.cn/authorize?state=public" })
    const perform = vi.fn(async (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => {
      if (action === "poll") current = pending()
      if (action === "finish") current = { ...current, phase: "ready", enabled: options?.enable, activation_pending: false, authorization_url: undefined, current_step: undefined }
      if (action === "bind") current = { ...current, subscription_state: "enabled" }
      return current
    })
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    expect(perform).not.toHaveBeenCalled()
    await open(phase === "permissions" ? "先使用已开通能力，其他稍后处理" : "我已完成授权")
    expect(perform).toHaveBeenCalledWith("finish", { capabilities: ids, enable: true })
    expect(perform.mock.calls.at(-1)).toEqual(["bind"])
  })

  it("accepts a later explicit disablement instead of retaining a stale first-activation intent", async () => {
    let current = pending()
    const perform = vi.fn(async (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => {
      if (action === "authorize") current = pending({ phase: "user", authorization_url: "https://accounts.feishu.cn/authorize?state=public" })
      if (action === "poll") current = pending({ activation_pending: false, subscription_state: "paused" })
      if (action === "finish") current = { ...current, enabled: options?.enable }
      return current
    })
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用"); await open("我已完成授权")
    expect(perform).toHaveBeenCalledWith("finish", { capabilities: ids, enable: false })
    expect(perform.mock.calls.map(([action]) => action)).toEqual(["check", "authorize", "poll", "finish"])
  })

  it("preserves an existing deliberately disabled and paused connection", async () => {
    const current = pending({ activation_pending: false, subscription_state: "paused" })
    const perform = vi.fn(async () => current)
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并保存")
    expect(perform.mock.calls).toEqual([["check"], ["authorize", { capabilities: ids }], ["finish", { capabilities: ids, enable: false }]])
  })
})

describe("Feishu business capability selection", () => {
  it("defaults only real executable exempt capabilities, never inferred approval or unsupported operations", () => {
    expect(defaultCapabilities([bot, user, capability("unsupported", "暂不支持", { status: "unsupported" }), capability("not-ready", "未实现", { executable: false }), capability("review", "待审核", { approval: "review_required" })])).toEqual([bot.id])
  })
  it("selects business groups while keeping mixed approval requirements separate and details collapsed", () => {
    const update = vi.fn()
    render(<FeishuCapabilitySelection capabilities={[bot, receive, user, capability("review", "群全量接收", { approval: "review_required" }), capability("unsupported", "本人发送", { status: "unsupported" })]} selected={[bot.id]} onChange={update} />)
    expect(screen.getByRole("checkbox", { name: "免审能力：消息与群组" }).getAttribute("aria-checked")).toBe("mixed")
    expect(screen.getByRole("checkbox", { name: "机器人发送" }).closest("details")?.open).toBe(false)
    fireEvent.click(screen.getByRole("checkbox", { name: "免审能力：消息与群组" }))
    expect(update).toHaveBeenLastCalledWith([bot.id, receive.id])
    tab(/需审核/)
    expect(screen.getByRole("checkbox", { name: "待飞书确认：消息与群组" }).getAttribute("aria-checked")).toBe("false")
    for (const element of screen.getAllByText("查看具体操作与权限")) fireEvent.click(element)
    expect(screen.getByRole("checkbox", { name: "读取本人群聊" })).toBeTruthy()
    expect(screen.getByText("待飞书确认")).toBeTruthy()
    expect(screen.getByText("需管理员审核")).toBeTruthy()
    expect(screen.queryByRole("checkbox", { name: "本人发送" })).toBeNull()
  })
})

describe("shared Feishu authorization", () => {
  it("loads the catalog without creating a connection and defaults all executable exempt work", async () => {
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ app_id: undefined, connected: false, enabled: false, phase: "disconnected", capabilities: [bot, receive, user], selected_capabilities: [user.id] })} act={perform} onChanged={async () => {}} />)
    await screen.findByText(/已选 2 项操作/)
    expect(screen.getByRole("button", { name: "连接飞书" })).toBeTruthy()
    expect(perform).not.toHaveBeenCalled()
  })
  it("presents two connection actions and moves technical logs to help", async () => {
    render(<DeviceConnection read={async () => view({ steps: [{ id: "old", state: "succeeded", message: "历史注册步骤", at: 1 }] })} act={async () => view()} diagnostics={async () => ({ connection: view(), audit_events: [] })} onChanged={async () => {}} />)
    await screen.findByRole("button", { name: "添加能力" })
    expect(screen.getByRole("button", { name: "管理连接" })).toBeTruthy()
    expect(screen.queryByText("历史注册步骤")).toBeNull()
    expect(screen.queryByRole("button", { name: "读取排查记录" })).toBeNull()
    await open("遇到问题？")
    fireEvent.click(screen.getByText("高级排查信息"))
    expect(screen.getByText(/历史注册步骤/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "读取排查记录" })).toBeTruthy()
  })
  it("advances one QR, saves partial grants, then connects PA without requiring every personal capability", async () => {
    const pending = view({ phase: "user", attempt_id: "attempt", authorization_url: "https://accounts.feishu.cn/authorize?state=public" })
    const perform = vi.fn(async (action: string) => action === "authorize" ? pending : action === "bind" ? view({ delivery_bound: true, subscription_state: "enabled" }) : view())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用")
    await screen.findByRole("link", { name: "打开飞书授权页面" })
    expect(screen.getAllByTitle("飞书授权二维码")).toHaveLength(1)
    await open("我已完成授权")
    await screen.findByRole("button", { name: "管理连接" })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["check", "authorize", "poll", "finish", "bind"])
    expect(perform.mock.calls[3]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: true }])
    expect(screen.getByText(/其他已开通能力继续保留/)).toBeTruthy()
  })

  it.each(["PLATFORM_IDENTITY_MISMATCH", "AUTHORIZATION_REJECTED"])("preserves %s without automatically finalizing or binding", async code => {
    const failure = { code, message: `当前授权失败：${code}`, retryable: true, trace_id: "trace-error" }
    const perform = vi.fn(async (action: string) => action === "authorize" ? view({ error: failure }) : view())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用")
    await screen.findByText(failure.message)
    expect(perform.mock.calls).toEqual([["check"], ["authorize", { capabilities: [bot.id, receive.id, user.id] }]])
    await open("先使用已开通能力，其他稍后处理")
    await screen.findByRole("button", { name: "管理连接" })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["check", "authorize", "finish", "bind"])
    expect(screen.queryByText(failure.message)).toBeNull()
  })
  it("keeps a failed finish visible and never binds a partially saved connection", async () => {
    const failure = { code: "PLATFORM_IDENTITY_MISMATCH", message: "扫码账号与此连接不同", retryable: true, trace_id: "trace-finish" }
    const perform = vi.fn(async (action: string) => action === "finish" ? view({ error: failure }) : view())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用")
    await screen.findByText(failure.message)
    expect(perform.mock.calls.map(call => call[0])).toEqual(["check", "authorize", "finish"])
    expect(screen.getByRole("button", { name: "重试当前授权" })).toBeTruthy()
  })
  it("stops automatic polling after a verification error and allows an explicit poll to recover", async () => {
    vi.useFakeTimers()
    try {
      const verifying = view({ current_step: { id: "user_identity", action: "poll", state: "verifying", message: "正在核验扫码账号", at: 1 } })
      const failure = { code: "PLATFORM_UNAVAILABLE", message: "飞书身份核验暂不可用", retryable: true, trace_id: "trace-verify" }
      let failed = true
      const perform = vi.fn(async (action: string) => action === "poll" && failed ? { ...verifying, error: failure } : view())
      render(<DeviceConnection read={async () => verifying} act={perform} onChanged={async () => {}} bindDelivery />)
      await act(async () => { await Promise.resolve() })
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "我已完成授权" })) })
      expect(screen.getByText(failure.message)).toBeTruthy()
      expect(screen.getByText("核验暂未完成，请点击“我已完成授权”重试。")).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(perform.mock.calls.map(call => call[0])).toEqual(["poll"])
      failed = false
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "我已完成授权" })) })
      expect(perform.mock.calls.map(call => call[0])).toEqual(["poll", "poll", "finish", "bind"])
      expect(screen.queryByText(failure.message)).toBeNull()
    } finally { vi.useRealTimers() }
  })


  it("checks fresh permissions without treating a previously selected revoked grant as exempt", async () => {
    const revoked = { ...bot, approval: "unknown" as const, status: "permission_required" as const, reason: "当前应用权限已撤销" }
    const document = capability("docs_read", "读取文档", { category: "docs", category_name: "文档", status: "not_selected" })
    const perform = vi.fn(async () => view({ capabilities: [revoked, document], selected_capabilities: [bot.id] }))
    render(<DeviceConnection read={async () => view({ capabilities: [bot], selected_capabilities: [bot.id] })} act={perform} onChanged={async () => {}} />)
    await open("添加能力")
    expect(perform).toHaveBeenCalledExactlyOnceWith("check")
    expect(screen.getByRole("checkbox", { name: "免审能力：文档" }).getAttribute("aria-checked")).toBe("true")
    expect(screen.queryByRole("checkbox", { name: "免审能力：消息与群组" })).toBeNull()
    expect(screen.getByText(/已选 2 项操作/)).toBeTruthy()
    tab(/需审核/)
    expect(screen.getByRole("checkbox", { name: "待飞书确认：消息与群组" }).getAttribute("aria-checked")).toBe("true")
  })
  it.each([false, true])("preserves existing non-exempt selections unless explicitly unchecked (%s)", async removeUnknown => {
    const review = capability("review_work", "已选审核能力", { approval: "review_required" })
    const unknown = capability("unknown_work", "已选待确认能力", { approval: "unknown" })
    const unselected = capability("unselected_work", "未选待确认能力", { approval: "unknown", status: "not_selected" })
    const document = capability("docs_read", "读取文档", { category: "docs", category_name: "文档", status: "not_selected" })
    const current = view({ capabilities: [bot, review, unknown, unselected, document], selected_capabilities: [bot.id, review.id, unknown.id] })
    const perform = vi.fn(async () => current)
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} />)
    await open("添加能力")
    expect(perform).toHaveBeenCalledExactlyOnceWith("check")
    expect(screen.getByRole("checkbox", { name: "免审能力：文档" }).getAttribute("aria-checked")).toBe("true")
    tab(/需审核/)
    expect(screen.getByRole("checkbox", { name: "已选审核能力" }).getAttribute("aria-checked")).toBe("true")
    expect(screen.getByRole("checkbox", { name: "已选待确认能力" }).getAttribute("aria-checked")).toBe("true")
    expect(screen.getByRole("checkbox", { name: "未选待确认能力" }).getAttribute("aria-checked")).toBe("false")
    if (removeUnknown) fireEvent.click(screen.getByRole("checkbox", { name: "已选待确认能力" }))
    await open("授权并启用")
    await waitFor(() => expect(perform).toHaveBeenCalledWith("finish", { capabilities: removeUnknown ? [bot.id, review.id, document.id] : [bot.id, review.id, unknown.id, document.id], enable: true }))
  })
  it("returns an unconnected user from help to the initial connection action", async () => {
    const current = view({ phase: "disconnected", app_id: undefined, connection_id: undefined, connected: false, enabled: false, capabilities: [user], selected_capabilities: [] })
    const perform = vi.fn(async () => ({ ...current, phase: "app" as const, attempt_id: "first", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }))
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} />)
    await open("遇到问题？")
    await open("返回飞书")
    expect(screen.getByRole("button", { name: "连接飞书" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "添加能力" })).toBeNull()
    await open("连接飞书")
    await screen.findByTitle("飞书授权二维码")
    expect(perform).toHaveBeenCalledExactlyOnceWith("app", { capabilities: [] })
  })
  it("keeps a failed fresh check on the connection page without enabling or resuming it", async () => {
    const failure = { code: "PLATFORM_UNAVAILABLE", message: "应用权限暂时无法核验", retryable: true, trace_id: "trace-check" }
    const current = view({ enabled: false, subscription_state: "paused" })
    const perform = vi.fn(async () => ({ ...current, error: failure }))
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力")
    expect(screen.getByText(failure.message)).toBeTruthy()
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    expect(screen.queryByRole("tablist", { name: "能力审核要求" })).toBeNull()
    expect(perform).toHaveBeenCalledExactlyOnceWith("check")
  })
  it("does not reuse first-connection enablement after the user disables and adds capabilities", async () => {
    let current = view({ app_id: undefined, phase: "disconnected", connected: false, enabled: false })
    const perform = vi.fn(async (action: string, options?: { enable?: boolean }) => {
      if (action === "app") current = { ...current, phase: "app", attempt_id: "first-app", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }
      if (action === "poll") current = view({ enabled: false })
      if (action === "finish") current = { ...current, enabled: options?.enable === true }
      return current
    })
    const disable = vi.fn(async () => { current = { ...current, enabled: false } })
    render(<DeviceConnection read={async () => current} act={perform} onDisable={disable} onChanged={async () => {}} />)
    await open("连接飞书")
    await open("我已完成授权")
    await open("授权并启用")
    await open("管理连接")
    await open("停用此助手连接")
    await open("返回飞书")
    await open("添加能力")
    expect(screen.getByText(/此助手当前停用，新增授权不会自动启用/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "授权并启用" })).toBeNull()
    await open("授权并保存")
    const finishes = perform.mock.calls.filter(call => call[0] === "finish")
    expect(finishes.map(call => call[1]?.enable)).toEqual([true, false])
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    expect(disable).toHaveBeenCalledOnce()
    expect(perform.mock.calls.map(call => call[0])).not.toContain("resume")
  })

  it("reopens the application QR and returns to verified exempt selection without silently enabling", async () => {
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ phase: "app", attempt_id: "attempt", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" })} act={perform} onChanged={async () => {}} />)
    await screen.findByTitle("飞书授权二维码")
    expect(perform).not.toHaveBeenCalled()
    await open("我已完成授权")
    await screen.findByRole("button", { name: "授权并启用" })
    expect(perform).toHaveBeenCalledExactlyOnceWith("poll", { attempt_id: "attempt" })
    expect(screen.getByText(/已选 3 项操作/)).toBeTruthy()
  })
  it("cancels only the current optional grant and never saves or rebinds it", async () => {
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ phase: "user", attempt_id: "attempt", authorization_url: "https://accounts.feishu.cn/authorize" })} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("暂时取消")
    await screen.findByText("已取消本次授权，已经开通的能力继续保留。")
    expect(perform).toHaveBeenCalledExactlyOnceWith("cancel", { attempt_id: "attempt" })
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
  })
  it("adds authorization to a disabled connection without enabling it or resuming paused delivery", async () => {
    const disabled = view({ enabled: false, subscription_state: "paused" })
    const perform = vi.fn(async () => disabled)
    render(<DeviceConnection read={async () => disabled} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并保存")
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(3))
    expect(perform.mock.calls[2]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: false }])
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    await open("管理连接"); await open("重新启用")
    await waitFor(() => expect(perform.mock.calls[3]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: true }]))
  })

  it("treats verified reception awaiting its first event as a test step, not missing approval", async () => {
    const pendingEvent = { ...receive, status: "unknown" as const, evidence: "platform_scope_query", reason: "权限已生效；事件订阅与实际收消息尚待验证" }
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ capabilities: [bot, pendingEvent], selected_capabilities: [bot.id, receive.id] })} act={perform} onChanged={async () => {}} bindDelivery />)
    await screen.findByText("接收权限已经生效，仍需向机器人发送测试消息以确认实际接收。")
    expect(screen.queryByRole("button", { name: "继续开通未完成的权限" })).toBeNull()
    expect(perform).not.toHaveBeenCalled()
  })


  it("replaces the complete selection at finish without restoring a capability the user unchecked", async () => {
    let current = view()
    const perform = vi.fn(async (action: string, options?: { capabilities?: string[] }) => {
      if (action === "authorize") current = view({ phase: "user", attempt_id: "selection", authorization_url: "https://accounts.feishu.cn/authorize?state=public" })
      if (action === "poll") current = view({ user_authorized: true, capabilities: [bot, receive, { ...user, approval: "exempt", status: "available" }] })
      if (action === "finish") current = { ...current, selected_capabilities: options?.capabilities ?? [], capabilities: current.capabilities?.map(item => options?.capabilities?.includes(item.id) ? item : { ...item, status: "not_selected" }) }
      return current
    })
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} />)
    await open("添加能力")
    fireEvent.click(screen.getByText("查看具体操作与权限"))
    fireEvent.click(screen.getByRole("checkbox", { name: "机器人发送" }))
    await open("授权并启用")
    await screen.findByTitle("飞书授权二维码")
    expect(current.selected_capabilities).toContain(bot.id)
    expect(perform.mock.calls.map(call => call[0])).toEqual(["check", "authorize"])
    await open("我已完成授权")
    expect(perform.mock.calls.find(call => call[0] === "finish")).toEqual(["finish", { capabilities: [receive.id, user.id], enable: true }])
    expect(current.selected_capabilities).toEqual([receive.id, user.id])
    expect(current.capabilities?.find(item => item.id === bot.id)?.status).toBe("not_selected")
  })


  it("keeps a user disablement made after a failed complete-selection attempt when retrying it", async () => {
    let current = view()
    let rejected = false
    const failure = { code: "AUTHORIZATION_REJECTED", message: "当前申请被拒绝", retryable: true, trace_id: "trace-retry" }
    const perform = vi.fn(async (action: string, options?: { enable?: boolean }) => {
      if (action === "authorize") { current = { ...current, error: rejected ? undefined : failure }; rejected = true }
      if (action === "finish") current = { ...current, enabled: options?.enable === true }
      return current
    })
    const disable = async () => { current = { ...current, enabled: false } }
    render(<DeviceConnection read={async () => current} act={perform} onDisable={disable} onChanged={async () => {}} />)
    await open("添加能力"); await open("授权并启用")
    await open("返回飞书"); await open("管理连接"); await open("停用此助手连接")
    await open("重试当前授权")
    expect(perform.mock.calls.find(call => call[0] === "finish")?.[1]?.enable).toBe(false)
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
  })

  it("retries only missing personal grants and retains already available capabilities", async () => {
    const blocked = capability("admin", "管理员审核项目", { identity: "user", status: "permission_required", approval: "review_required" })
    const current = view({ capabilities: [bot, { ...receive, status: "unknown", evidence: "platform_scope_query" }, user, blocked], selected_capabilities: [bot.id, receive.id, user.id, blocked.id] })
    const perform = vi.fn(async () => current)
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} />)
    await open("仅补充未完成的本人授权")
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(2))
    expect(perform.mock.calls[0]).toEqual(["authorize", { capabilities: [user.id] }])
    expect(perform.mock.calls[1]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id, blocked.id], enable: true }])
  })
  it("preserves successful Feishu authorization when PA binding fails and offers a separate retry", async () => {
    const perform = vi.fn(async (action: string) => { if (action === "bind") throw new Error("network"); return view() })
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用")
    await screen.findByText(/接入助手消息未完成/)
    await open("管理连接")
    expect(screen.getByRole("button", { name: "重新接入助手消息" })).toBeTruthy()
  })
  it("manages assistant disabling and SW push pause separately, refreshes delivery address without QR", async () => {
    let current = view({ subscription_state: "enabled", delivery_bound: true })
    const disable = vi.fn(async () => { current = view({ enabled: false, subscription_state: "enabled", delivery_bound: true }) })
    const perform = vi.fn(async () => current)
    render(<DeviceConnection read={async () => current} act={perform} onDisable={disable} onChanged={async () => {}} bindDelivery />)
    await open("管理连接"); await open("更新助手接收地址")
    await waitFor(() => expect(perform).toHaveBeenCalledExactlyOnceWith("bind", {}))
    await open("停用此助手连接")
    await waitFor(() => expect(disable).toHaveBeenCalledOnce())
    expect(perform).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "暂停向助手推送" })).toBeTruthy()
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
  })

  it("can associate an application when exemption metadata is still unknown, without assuming exemption", async () => {
    const catalog = view({ app_id: undefined, phase: "disconnected", capabilities: [{ ...bot, approval: "unknown" }, user], selected_capabilities: [bot.id] })
    const perform = vi.fn(async () => view({ phase: "app", app_id: undefined, authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }))
    render(<DeviceConnection read={async () => catalog} act={perform} onChanged={async () => {}} />)
    await screen.findByText(/已选 0 项操作/)
    await open("连接飞书")
    expect(perform).toHaveBeenCalledExactlyOnceWith("app", { capabilities: [bot.id] })
    expect(screen.getAllByTitle("飞书授权二维码")).toHaveLength(1)
  })
  it("allows leaving an official permission review with already opened work and preserves paused delivery", async () => {
    const current = view({ phase: "permissions", subscription_state: "paused", authorization_url: "https://open.feishu.cn/page/scope-apply?clientID=app&scopes=search%3Amessage" })
    const perform = vi.fn(async () => view({ subscription_state: "paused" }))
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await screen.findByTitle("飞书授权二维码")
    await open("先使用已开通能力，其他稍后处理")
    await screen.findByRole("button", { name: "管理连接" })
    expect(perform).toHaveBeenCalledExactlyOnceWith("finish", { capabilities: [bot.id, receive.id, user.id], enable: true })
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
  })

  it("never renders an unofficial or expired QR link", async () => {
    render(<DeviceConnection read={async () => view({ phase: "user", authorization_url: "https://example.com/?token=secret" })} act={async () => view()} onChanged={async () => {}} />)
    await screen.findByText(/当前二维码已过期或无法验证/)
    expect(screen.queryByRole("link", { name: "打开飞书授权页面" })).toBeNull()
  })

  it("keeps an oversized official permission link usable without crashing QR generation", async () => {
    render(<DeviceConnection read={async () => view({ phase: "permissions", authorization_url: `https://open.feishu.cn/page/scope-apply?scopes=${"x".repeat(3000)}` })} act={async () => view()} onChanged={async () => {}} />)
    await screen.findByText("授权项目较多，请打开飞书授权页面继续。")
    expect(screen.getByRole("link", { name: "打开飞书授权页面" })).toBeTruthy()
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
  })

  it("does not continue finalize or bind after the host unmounts", async () => {
    let resolve!: (value: ConnectorAuthorization) => void
    const pending = new Promise<ConnectorAuthorization>(done => { resolve = done })
    const perform = vi.fn((action: string) => action === "check" ? Promise.resolve(view()) : pending)
    const component = render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("添加能力"); await open("授权并启用")
    component.unmount()
    await act(async () => { resolve(view()); await pending })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["check", "authorize"])
  })
})
