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

describe('exact operation authorization',()=>{
  it('keeps a successful QR receipt incomplete when the requested scope is still missing',async()=>{
    const pending=view({authorization_result:{status:'incomplete',mode:'manual',capabilities:[user.id],missing_permissions:[{scope:'im:chat:read',identity:'user',status:'permission_required'}],next_action:'请应用所有者开通并发布后重新核验',manual_url:'https://open.feishu.cn/app/app/auth'}})
    const perform=vi.fn(async(_action:ConnectorAuthorizationAction)=>pending)
    render(<DeviceConnection read={async()=>view()} act={perform} authorizationCapabilities={[user.id]} onChanged={async()=>{}} />)
    await screen.findByText('请应用所有者开通并发布后重新核验')
    expect(perform.mock.calls.map(c=>c[0])).toEqual(['authorize'])
    expect(screen.queryByTitle('飞书授权二维码')).toBeNull()
    expect(screen.getByRole('link',{name:'打开飞书权限管理'}).getAttribute('href')).toBe('https://open.feishu.cn/app/app/auth')
    await open('我已处理，重新核验')
    expect(perform.mock.calls.map(c=>c[0])).toEqual(['authorize','check'])
  })
  it('does not automatically start another QR for a known manual requirement',async()=>{
    const pending=view({authorization_result:{status:'partial',mode:'manual',capabilities:[user.id],missing_permissions:[],next_action:'等待管理员审核'}})
    const perform=vi.fn(async(_action:ConnectorAuthorizationAction)=>pending)
    render(<DeviceConnection read={async()=>pending} act={perform} authorizationCapabilities={[user.id]} onChanged={async()=>{}} />)
    await screen.findByText('等待管理员审核')
    expect(perform).not.toHaveBeenCalled()
    expect(screen.queryByTitle('飞书授权二维码')).toBeNull()
  })
  it('starts focused application registration despite a broader manual connection overview',async()=>{
    const pending=view({authorization_result:{status:'partial',mode:'manual',capabilities:[bot.id,user.id],missing_permissions:[],next_action:'其他本人权限需要发布'}})
    const perform=vi.fn(async()=>view({phase:'permissions',authorization_url:'https://open.feishu.cn/page/launcher?user_code=bot-permissions',authorization_result:{status:'waiting',mode:'automatic',capabilities:[bot.id],missing_permissions:[],next_action:'请应用所有者确认'}}))
    render(<DeviceConnection read={async()=>pending} act={perform} authorizationCapabilities={[bot.id]} onChanged={async()=>{}} />)
    await screen.findByTitle('飞书授权二维码')
    expect(perform).toHaveBeenCalledExactlyOnceWith('authorize',{capabilities:[bot.id]})
    expect(screen.getByRole('link',{name:'打开飞书授权页面'}).getAttribute('href')).toContain('bot-permissions')
  })
  it('commits a restored pending selection after a successful manual recheck',async()=>{
    const progress:NonNullable<ConnectorAuthorization['authorization_result']>={status:'incomplete',mode:'manual',capabilities:[user.id],missing_permissions:[],next_action:'等待管理员审核'}
    const pending=view({selected_capabilities:[bot.id],authorization_result:progress})
    const perform=vi.fn(async(_action:ConnectorAuthorizationAction,_options?:ConnectorAuthorizationOptions)=>view({authorization_result:{...progress,status:'complete'}}))
    render(<DeviceConnection read={async()=>pending} act={perform} onChanged={async()=>{}} />)
    await open('我已处理，重新核验')
    expect(perform.mock.calls).toEqual([['check',{}],['finish',{capabilities:[bot.id,user.id],enable:true}]])
  })
  it.each(['manual','waiting','unknown'] as const)('does not reuse a previous operation’s %s authorization for a different card',async status=>{
    const old=view({phase:status==='waiting'?'permissions':'ready',authorization_url:status==='waiting'?'https://open.feishu.cn/page/launcher?user_code=old-scope':undefined,authorization_result:status==='unknown'?undefined:{status:status==='waiting'?'waiting':'incomplete',mode:'manual',capabilities:[bot.id],missing_permissions:[],next_action:'另一个操作的处理说明'}})
    const perform=vi.fn(async(_action:ConnectorAuthorizationAction,_options?:ConnectorAuthorizationOptions)=>view({phase:'user',authorization_url:'https://accounts.feishu.cn/oauth?user_code=correct-scope',authorization_result:{status:'waiting',mode:'automatic',capabilities:[user.id],missing_permissions:[],next_action:'本次授权'}}))
    render(<DeviceConnection read={async()=>old} act={perform} authorizationCapabilities={[user.id]} onChanged={async()=>{}} />)
    await screen.findByRole('link',{name:'打开飞书授权页面'})
    expect(perform).toHaveBeenCalledExactlyOnceWith('authorize',{capabilities:[user.id]})
    expect(screen.getByRole('link',{name:'打开飞书授权页面'}).getAttribute('href')).toContain('correct-scope')
    expect(screen.queryByText('另一个操作的处理说明')).toBeNull()
  })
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
    expect(screen.getByRole("heading", { name: "连接飞书" })).toBeTruthy()
    expect(screen.getByText(/权限由飞书官方页面统一选择/)).toBeTruthy()
    expect(screen.queryByText("旧应用账号")).toBeNull()
    expect(screen.queryByRole("button", { name: "移除连接并重新连接" })).toBeNull()
    expect(screen.queryByTitle("飞书授权二维码")).toBeNull()
    await open("遇到问题？")
    expect(screen.queryByText("旧排查记录")).toBeNull()
    expect(screen.queryByText(/old-trace|旧授权步骤/)).toBeNull()
    expect(screen.getByText("连接编号：尚未创建")).toBeTruthy()
    await open("返回飞书"); await open("连接飞书")
    expect(perform.mock.calls).toEqual([["remove", { expected_connection_id: "connection" }], ["authorize", { capabilities: [fresh.id] }]])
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
    expect(perform.mock.calls).toEqual([["remove", { expected_connection_id: "connection" }], ["authorize", { capabilities: [] }]])
    expect(screen.getByTitle("飞书授权二维码")).toBeTruthy()
  })
  it("uses a recovered fresh catalog instead of the removed selection", async () => {
    const fresh = capability("docs_new", "新的文档权限")
    const read = vi.fn().mockResolvedValueOnce(view()).mockResolvedValueOnce(disconnected({ capabilities: [fresh] }))
    const perform = vi.fn(async () => disconnected({ catalog_unavailable: true }))
    render(<DeviceConnection read={read} act={perform} onChanged={async () => {}} />)
    await open("管理连接"); await open("移除连接并重新连接"); await open("确认移除连接"); await open("重新读取工作能力")
    expect(screen.getByText(/权限由飞书官方页面统一选择/)).toBeTruthy()
    expect(screen.getAllByText(/新的文档权限/).length).toBeGreaterThan(0); expect(screen.queryByRole("checkbox")).toBeNull()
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

  it.each([false,true])('completes first connection with partial permissions without another QR; focused=%s',async focused=>{
    const progress:NonNullable<ConnectorAuthorization['authorization_result']>={status:'partial',mode:'manual',capabilities:ids,missing_permissions:[{scope:'optional:read',identity:'user',status:'permission_required'}],next_action:'可选权限未开通'}
    let current=pending({authorization_result:progress})
    const perform=vi.fn(async(action:ConnectorAuthorizationAction,options?:ConnectorAuthorizationOptions)=>{if(action==='finish')current={...current,enabled:options?.enable,activation_pending:false};return current})
    render(<DeviceConnection read={async()=>current} act={perform} authorizationCapabilities={focused?ids:undefined} onChanged={async()=>{}} />)
    await screen.findByText('可选权限未开通')
    if(focused) expect(perform).not.toHaveBeenCalled()
    else await waitFor(()=>expect(perform).toHaveBeenCalledExactlyOnceWith('finish',{capabilities:ids,enable:true}))
    expect(screen.queryByTitle('飞书授权二维码')).toBeNull()
  })

  it.each([false,true])("enables a new replacement connection after the official flow, including remount (%s)",async remount=>{
    let current=disconnected({capabilities:[bot,receive],activation_pending:false})
    const perform=vi.fn(async(action:ConnectorAuthorizationAction,options?:ConnectorAuthorizationOptions)=>{
      if(action==="authorize") current=pending({phase:"app",app_id:undefined,authorization_url:"https://open.feishu.cn/page/cli?user_code=new-public"})
      if(action==="poll") current=pending()
      if(action==="finish") current={...current,enabled:options?.enable,activation_pending:false}
      if(action==="bind") current={...current,subscription_state:"enabled"}
      return current
    })
    const props={read:async()=>current,act:perform,onChanged:async()=>{},bindDelivery:true}
    let component=render(<DeviceConnection {...props}/>);await open("连接飞书")
    if(remount){component.unmount();component=render(<DeviceConnection {...props}/>)}
    await open("我已完成授权")
    expect(perform).toHaveBeenCalledWith("finish",{capabilities:ids,enable:true})
    expect(perform.mock.calls.at(-1)).toEqual(["bind"])
    expect(current.subscription_state).toBe("enabled")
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
    await open("补充授权"); await open("我已完成授权")
    expect(perform).toHaveBeenCalledWith("finish", { capabilities: ids, enable: false })
    expect(perform.mock.calls.map(([action]) => action)).toEqual(["authorize", "poll", "finish"])
  })

  it("preserves an existing deliberately disabled and paused connection", async () => {
    const current = pending({ activation_pending: false, subscription_state: "paused" })
    const perform = vi.fn(async () => current)
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("补充授权")
    expect(perform.mock.calls).toEqual([["authorize", { capabilities: ids }], ["finish", { capabilities: ids, enable: false }]])
  })
})

describe("Feishu business capability selection", () => {
  it("defaults executable capabilities regardless of approval, excluding personal sending and unsupported work", () => {
    expect(defaultCapabilities([bot,user,capability("unsupported","未支持",{status:"unsupported"}),capability("not-ready","未实现",{executable:false}),capability("review","待审核",{approval:"review_required"}),capability("user_send","本人发送",{identity:"user",scopes:["im:message.send_as_user"]})])).toEqual([bot.id,user.id,"review"])
  })
  it("shows permission details without a second local selection", () => {
    const update=vi.fn()
    render(<FeishuCapabilitySelection capabilities={[bot,user]} selected={[bot.id]} onChange={update} />)
    expect(screen.queryByRole("checkbox")).toBeNull()
    expect(screen.getByText(/官方推荐权限/)).toBeTruthy()
    expect(screen.getByText(/查看当前可用的工作能力/)).toBeTruthy()
    expect(update).not.toHaveBeenCalled()
  })

})

describe("shared Feishu authorization", () => {
  it("loads the catalog without creating a connection and defaults all executable exempt work", async () => {
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ app_id: undefined, connected: false, enabled: false, phase: "disconnected", capabilities: [bot, receive, user], selected_capabilities: [user.id] })} act={perform} onChanged={async () => {}} />)
    await screen.findByText(/权限由飞书官方页面统一选择/)
    expect(screen.getByRole("button", { name: "连接飞书" })).toBeTruthy()
    expect(perform).not.toHaveBeenCalled()
  })
  it("presents two connection actions and moves technical logs to help", async () => {
    render(<DeviceConnection read={async () => view({ steps: [{ id: "old", state: "succeeded", message: "历史注册步骤", at: 1 }] })} act={async () => view()} diagnostics={async () => ({ connection: view(), audit_events: [] })} onChanged={async () => {}} />)
    await screen.findByRole("button", { name: "补充授权" })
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
    await open("补充授权")
    await screen.findByRole("link", { name: "打开飞书授权页面" })
    expect(screen.getAllByTitle("飞书授权二维码")).toHaveLength(1)
    await open("我已完成授权")
    await screen.findByRole("button", { name: "管理连接" })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["authorize", "poll", "finish", "bind"])
    expect(perform.mock.calls[2]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: true }])
    expect(screen.getByText(/其他已开通能力继续保留/)).toBeTruthy()
  })

  it.each(["PLATFORM_IDENTITY_MISMATCH", "AUTHORIZATION_REJECTED"])("preserves %s without automatically finalizing or binding", async code => {
    const failure = { code, message: `当前授权失败：${code}`, retryable: true, trace_id: "trace-error" }
    const perform = vi.fn(async (action: string) => action === "authorize" ? view({ error: failure }) : view())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("补充授权")
    await screen.findByText(failure.message)
    expect(perform.mock.calls).toEqual([["authorize", { capabilities: [bot.id, receive.id, user.id] }]])
    await open("先使用已开通能力，其他稍后处理")
    await screen.findByRole("button", { name: "管理连接" })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["authorize", "finish", "bind"])
    expect(screen.queryByText(failure.message)).toBeNull()
  })
  it("keeps a failed finish visible and never binds a partially saved connection", async () => {
    const failure = { code: "PLATFORM_IDENTITY_MISMATCH", message: "扫码账号与此连接不同", retryable: true, trace_id: "trace-finish" }
    const perform = vi.fn(async (action: string) => action === "finish" ? view({ error: failure }) : view())
    render(<DeviceConnection read={async () => view()} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("补充授权")
    await screen.findByText(failure.message)
    expect(perform.mock.calls.map(call => call[0])).toEqual(["authorize", "finish"])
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


  it("requests supported work directly and preserves existing pending selections", async () => {
    const pending=capability("pending","待审核能力",{approval:"review_required",status:"permission_required"})
    const current=view({capabilities:[bot,user,pending],selected_capabilities:[bot.id,pending.id]})
    const perform=vi.fn(async(action:string)=>action==="authorize"?{...current,phase:"user" as const,authorization_url:"https://accounts.feishu.cn/authorize?state=public"}:current)
    render(<DeviceConnection read={async()=>current} act={perform} onChanged={async()=>{}} />)
    await open("补充授权")
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize",{capabilities:[bot.id,user.id,pending.id]})
    expect(screen.queryByRole("checkbox")).toBeNull()
  })
  it("returns an unconnected user from help to the initial connection action", async () => {
    const current = view({ phase: "disconnected", app_id: undefined, connection_id: undefined, connected: false, enabled: false, capabilities: [bot, user], selected_capabilities: [] })
    const perform = vi.fn(async () => ({ ...current, phase: "app" as const, attempt_id: "first", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }))
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} />)
    await open("遇到问题？")
    await open("返回飞书")
    expect(screen.getByRole("button", { name: "连接飞书" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "补充授权" })).toBeNull()
    await open("连接飞书")
    await screen.findByTitle("飞书授权二维码")
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", { capabilities: [bot.id] })
  })
  it("keeps a failed fresh check on the connection page without enabling or resuming it", async () => {
    const failure = { code: "PLATFORM_UNAVAILABLE", message: "应用权限暂时无法核验", retryable: true, trace_id: "trace-check" }
    const current = view({ enabled: false, subscription_state: "paused" })
    const perform = vi.fn(async () => ({ ...current, error: failure }))
    render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("补充授权")
    expect(screen.getByText(failure.message)).toBeTruthy()
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    expect(screen.queryByRole("tablist", { name: "能力审核要求" })).toBeNull()
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", {capabilities:[bot.id,receive.id,user.id]})
  })
  it("does not reuse first-connection enablement after the user disables and adds capabilities", async () => {
    let current = view({ app_id: undefined, phase: "disconnected", connected: false, enabled: false })
    const perform = vi.fn(async (action: string, options?: { enable?: boolean }) => {
      if (action === "authorize" && !current.app_id) current = { ...current, phase: "app", attempt_id: "first-app", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }
      if (action === "poll") current = view({ enabled: false })
      if (action === "finish") current = { ...current, enabled: options?.enable === true }
      return current
    })
    const disable = vi.fn(async () => { current = { ...current, enabled: false } })
    render(<DeviceConnection read={async () => current} act={perform} onDisable={disable} onChanged={async () => {}} />)
    await open("连接飞书")
    await open("我已完成授权")

    await open("管理连接")
    await open("停用此助手连接")
    await open("返回飞书")
    await open("补充授权")
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "授权并启用" })).toBeNull()

    const finishes = perform.mock.calls.filter(call => call[0] === "finish")
    expect(finishes.map(call => call[1]?.enable)).toEqual([true, false])
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    expect(disable).toHaveBeenCalledOnce()
    expect(perform.mock.calls.map(call => call[0])).not.toContain("resume")
  })

  it("finishes a resumed official application flow without returning to a local permission picker",async()=>{
    const current=view({phase:"app",app_id:undefined,activation_pending:true,authorization_url:"https://open.feishu.cn/page/cli?user_code=public"})
    const perform=vi.fn(async(_action:string)=>view())
    render(<DeviceConnection read={async()=>current} act={perform} onChanged={async()=>{}} />)
    await open("我已完成授权")
    expect(perform.mock.calls.map(call=>call[0])).toEqual(["poll","finish"])
    expect(screen.queryByRole("checkbox")).toBeNull()
  })
  it("adds authorization to a disabled connection without enabling it or resuming paused delivery", async () => {
    const disabled = view({ enabled: false, subscription_state: "paused" })
    const perform = vi.fn(async () => disabled)
    render(<DeviceConnection read={async () => disabled} act={perform} onChanged={async () => {}} bindDelivery />)
    await open("补充授权")
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(2))
    expect(perform.mock.calls[1]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: false }])
    expect(screen.getByText("已在此助手中停用")).toBeTruthy()
    await open("管理连接"); await open("重新启用")
    await waitFor(() => expect(perform.mock.calls[2]).toEqual(["finish", { capabilities: [bot.id, receive.id, user.id], enable: true }]))
  })

  it("treats verified reception awaiting its first event as a test step, not missing approval", async () => {
    const pendingEvent = { ...receive, status: "unknown" as const, evidence: "platform_scope_query", reason: "权限已生效；事件订阅与实际收消息尚待验证" }
    const perform = vi.fn(async () => view())
    render(<DeviceConnection read={async () => view({ capabilities: [bot, pendingEvent], selected_capabilities: [bot.id, receive.id] })} act={perform} onChanged={async () => {}} bindDelivery />)
    await screen.findByText("接收权限已经生效，仍需向机器人发送测试消息以确认实际接收。")
    expect(screen.queryByRole("button", { name: "继续开通未完成的权限" })).toBeNull()
    expect(perform).not.toHaveBeenCalled()
  })


  it("a chat recovery starts the failed capability automatically and retains other work", async()=>{
    const perform=vi.fn(async(action:string)=>view({phase:action==="authorize"?"user":"ready",authorization_url:action==="authorize"?"https://accounts.feishu.cn/authorize?state=public":undefined,authorization_result:{status:action==="authorize"?"waiting":"complete",mode:"automatic",capabilities:[user.id],missing_permissions:[],next_action:""}}))
    render(<DeviceConnection read={async()=>view()} act={perform} authorizationCapabilities={[user.id]} onChanged={async()=>{}} />)
    await screen.findByTitle("飞书授权二维码")
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize",{capabilities:[user.id]})
    await open("我已完成授权")
    expect(perform).toHaveBeenCalledWith("finish",{capabilities:[bot.id,receive.id,user.id],enable:true})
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
    await open("补充授权")
    await open("管理连接"); await open("停用此助手连接")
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
    await open("补充授权")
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
    await screen.findByText(/权限由飞书官方页面统一选择/)
    await open("连接飞书")
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", { capabilities: [bot.id] })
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
    await open("补充授权")
    component.unmount()
    await act(async () => { resolve(view()); await pending })
    expect(perform.mock.calls.map(call => call[0])).toEqual(["authorize"])
  })
})


describe("first Feishu connection from a chat card", () => {
 it("keeps the robot fallback when the capability catalog is unavailable", async () => {
  const catalog = disconnected({ catalog_unavailable: true, selected_capabilities: [bot.id, user.id] })
  const perform = vi.fn(async () => view({ phase: "app", authorization_url: "https://open.feishu.cn/page/cli?user_code=public" }))
  render(<DeviceConnection read={async () => catalog} act={perform} onChanged={async () => {}} />)
  await open("连接飞书")
  expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", { capabilities: [bot.id] })
 })
 it("immediately requests the official QR with robot capabilities only", async () => {
  const catalog=disconnected({capabilities:[bot,receive,user,capability("user_send","以本人身份发送",{identity:"user",status:"unsupported",executable:false,approval:"review_required"})]});
  const perform=vi.fn(async()=>view({phase:"app",authorization_url:"https://open.feishu.cn/page/cli?user_code=public",expires_at:Math.floor(Date.now()/1000)+300}));
  render(<DeviceConnection read={async()=>catalog} act={perform} autoAuthorize onChanged={async()=>{}} />);
  await screen.findByTitle("飞书授权二维码");
  expect(perform).toHaveBeenCalledTimes(1);
  expect(perform.mock.calls[0]).toEqual(["authorize",{capabilities:[bot.id,receive.id]}]);
 });
 it("keeps settings manual and resumes an existing QR instead of creating another", async () => {
  const perform=vi.fn(async()=>view());
  const first=render(<DeviceConnection read={async()=>disconnected({capabilities:[bot]})} act={perform} onChanged={async()=>{}} />);
  await screen.findByRole("button",{name:"连接飞书"});expect(perform).not.toHaveBeenCalled();first.unmount();
  render(<DeviceConnection read={async()=>view({phase:"user",authorization_url:"https://accounts.feishu.cn/oauth/v1/device/verify?user_code=public"})} act={perform} autoAuthorize onChanged={async()=>{}} />);
  await screen.findByTitle("飞书授权二维码");expect(perform).not.toHaveBeenCalled();
 });
});


it("keeps chat authorization simple while the official QR is being prepared", async () => {
 let finish!:(value:ConnectorAuthorization)=>void;
 const perform=vi.fn(()=>new Promise<ConnectorAuthorization>(resolve=>{finish=resolve}));
 render(<DeviceConnection read={async()=>disconnected({capabilities:[bot,user]})} act={perform} autoAuthorize onChanged={async()=>{}} />);
 await waitFor(()=>expect(perform).toHaveBeenCalledTimes(1));
 expect(screen.getByRole("status").textContent).toContain("正在处理飞书授权");
 expect(screen.queryByText(user.name)).toBeNull();
 await act(async()=>finish(view({phase:"app",authorization_url:"https://open.feishu.cn/page/cli?user_code=public"})));
 await screen.findByTitle("飞书授权二维码");
});

describe("connector management detail", () => {
  it("shows only rules for a BA host and keeps destructive actions behind confirmation", async () => {
    const disable = vi.fn(async () => {})
    const perform = vi.fn(async () => view({ capabilities: [bot], selected_capabilities: [bot.id] }))
    render(<DeviceConnection read={async () => view({ capabilities: [bot], selected_capabilities: [bot.id] })} act={perform} onChanged={async () => {}} onDisable={disable} detail={{ title: "飞书", rules: <p>规则内容</p> }} />)
    await screen.findByText("规则内容")
    expect(screen.queryByRole("tablist")).toBeNull()
    expect(screen.queryByText("有授权事项需要处理")).toBeNull()
    fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
    await screen.findByRole("menuitem", { name: "在此助手中停用" })
    expect(screen.getByRole("menuitem", { name: "飞书官方推荐权限" }).textContent).toContain("查看全部权限及开通情况")
    expect(screen.getByRole("menuitem", { name: "移除连接并重新连接" }).textContent).toContain("清除 SW 中的凭据并停止收消息")
    fireEvent.click(screen.getByRole("menuitem", { name: "在此助手中停用" }))
    expect(disable).not.toHaveBeenCalled()
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }))
    expect(disable).not.toHaveBeenCalled()
  })
  it("does not expose rules before connecting, and keeps the QR flow after opening permissions", async () => {
    const perform = vi.fn(async () => disconnected({ phase: "app", authorization_url: "https://open.feishu.cn/page/cli?user_code=test" }))
    render(<DeviceConnection read={async () => disconnected()} act={perform} onChanged={async () => {}} detail={{ title: "飞书", rules: <p>规则内容</p> }} />)
    await screen.findByRole("button", { name: "连接飞书" })
    expect(screen.getByText("未连接")).toBeTruthy()
    fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
    fireEvent.click(await screen.findByRole("menuitem", { name: "飞书官方推荐权限" }))
    await open("补充授权")
    expect(screen.queryByText("规则内容")).toBeNull()
    expect(await screen.findByTitle("飞书授权二维码")).toBeTruthy()
  })
  it("shows PA preferences and push controls without making a second authorization read", async () => {
    const read = vi.fn(async () => view({ capabilities: [bot], selected_capabilities: [bot.id], subscription_state: "paused" }))
    const perform = vi.fn(async (action: string) => view({ subscription_state: action === "resume" ? "enabled" : "paused" }))
    render(<DeviceConnection read={read} act={perform} onChanged={async () => {}} bindDelivery detail={{ title: "飞书", rules: <p>规则内容</p>, preferences: <p>来自原规则的偏好</p>, pushFrequency: <p>宿主提供的推送频率</p> }} />)
    await screen.findByText("规则内容")
    fireEvent.mouseDown(screen.getByRole("tab", { name: "消息推送" }), { button: 0, ctrlKey: false })
    expect(screen.getByText("宿主提供的推送频率")).toBeTruthy()
    const push = screen.getByRole("switch", { name: "向助手推送" })
    expect(push.getAttribute("aria-checked")).toBe("false")
    await act(async () => { fireEvent.click(push) })
    expect(perform).toHaveBeenCalledWith("resume", {})
    expect(push.getAttribute("aria-checked")).toBe("true")
    await act(async () => { fireEvent.click(push) })
    expect(perform).toHaveBeenLastCalledWith("pause", {})
    expect(push.getAttribute("aria-checked")).toBe("false")
    expect(read).toHaveBeenCalledOnce()
  })
})

it("管理详情的权限提醒可折叠，明细默认收起，续办授权留在二级页", async () => {
  const current = view({ capabilities: [{ ...bot, status: "permission_required" }], selected_capabilities: [bot.id], permissions: [{ scope: "im:message", name: "读取消息", identity: "bot", app_status: "missing" }] })
  render(<DeviceConnection read={async () => current} act={async () => current} onChanged={async () => {}} detail={{ title: "飞书", rules: <p>规则内容</p> }} />)
  await screen.findByText("有 1 项权限需要管理员在飞书开通")
  expect(screen.getByText("查看是哪些权限").closest("details")?.open).toBe(false)
  expect(screen.queryByRole("button", { name: "继续开通未完成的权限" })).toBeNull()
  expect(screen.getByRole("link", { name: "打开飞书权限管理" }).getAttribute("href")).toContain("/app/app/auth")
  fireEvent.click(screen.getByRole("button", { name: /^收起$/ }))
  expect(screen.getByText("1 项权限待管理员开通")).toBeTruthy()
  expect(screen.queryByRole("link", { name: "打开飞书权限管理" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "1 项权限待管理员开通 展开 ›" }))
  expect(screen.getByRole("button", { name: "我已处理，重新核验" })).toBeTruthy()
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "飞书官方推荐权限" }))
  expect(await screen.findByRole("button", { name: "继续开通未完成的权限" })).toBeTruthy()
})

it("权限提醒刷新后保留收起，顺序变化不展开，同数量的新权限重新展开", async () => {
  localStorage.clear()
  const permission = (scope: string) => ({ scope, name: scope, identity: "bot" as const, app_status: "missing" as const })
  let current = view({ capabilities: [bot], selected_capabilities: [bot.id], permissions: [permission("calendar:read"), permission("calendar:write")] })
  const props = { read: async () => current, act: async () => current, onChanged: async () => {}, detail: { title: "飞书", rules: <p>规则内容</p> } }
  const first = render(<DeviceConnection {...props} />)
  await screen.findByRole("button", { name: "收起" })
  fireEvent.click(screen.getByRole("button", { name: "收起" }))
  first.unmount()
  current = { ...current, permissions: [...current.permissions!].reverse() }
  render(<DeviceConnection {...props} />)
  await screen.findByText("规则内容")
  expect(screen.queryByRole("button", { name: "收起" })).toBeNull()
  expect(screen.getByRole("button", { name: "2 项权限待管理员开通 展开 ›" })).toBeTruthy()
  current = { ...current, permissions: [permission("calendar:read"), permission("calendar:delete")] }
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "重新核验权限" }))
  expect(await screen.findByRole("button", { name: "收起" })).toBeTruthy()
  localStorage.clear()
})

it("权限提醒按连接器名分别记忆", async () => {
  localStorage.clear()
  const current = view({ capabilities: [bot], selected_capabilities: [bot.id], permissions: [{ scope: "calendar:read", name: "查看日程", identity: "bot", app_status: "missing" }] })
  const props = { read: async () => current, act: async () => current, onChanged: async () => {} }
  const first = render(<DeviceConnection {...props} detail={{ name: "connector.builtin.feishu", title: "飞书" }} />)
  fireEvent.click(await screen.findByRole("button", { name: "收起" }))
  first.unmount()
  render(<DeviceConnection {...props} detail={{ name: "connector.personal.feishu", title: "飞书" }} />)
  expect(await screen.findByRole("button", { name: "收起" })).toBeTruthy()
  localStorage.clear()
})

it("localStorage 读写失败时仍可收起，重新打开时恢复默认展开", async () => {
  const current = view({ capabilities: [bot], selected_capabilities: [bot.id], permissions: [{ scope: "calendar:read", name: "查看日程", identity: "bot", app_status: "missing" }] })
  const props = { read: async () => current, act: async () => current, onChanged: async () => {}, detail: { title: "飞书" } }
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("unavailable") })
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("unavailable") })
  try {
    const first = render(<DeviceConnection {...props} />)
    fireEvent.click(await screen.findByRole("button", { name: "收起" }))
    expect(screen.getByRole("button", { name: "1 项权限待管理员开通 展开 ›" })).toBeTruthy()
    first.unmount()
    render(<DeviceConnection {...props} />)
    expect(await screen.findByRole("button", { name: "收起" })).toBeTruthy()
  } finally { read.mockRestore(); write.mockRestore(); localStorage.clear() }
})

it("权限开通后清除折叠记录，再次缺失或更换连接时展开", async () => {
  localStorage.clear()
  let current = view({ connection_id: "connection-1", capabilities: [bot], selected_capabilities: [bot.id], permissions: [{ scope: "calendar:read", name: "查看日程", identity: "bot", app_status: "missing" }] })
  const props = { read: async () => current, act: async () => current, onChanged: async () => {}, detail: { name: "connector.builtin.feishu", title: "飞书" } }
  const first = render(<DeviceConnection {...props} />)
  fireEvent.click(await screen.findByRole("button", { name: "收起" }))
  const check = async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
    const item = await screen.findByRole("menuitem", { name: "重新核验权限" })
    await act(async () => { fireEvent.click(item) })
  }
  current = { ...current, permissions: current.permissions!.map(item => ({ ...item, app_status: "granted" })) }
  await check()
  await waitFor(() => expect(screen.queryByText("1 项权限待管理员开通")).toBeNull())
  expect(Object.keys(localStorage).filter(key => key.startsWith("blade-connector-notice:connector.builtin.feishu:"))).toEqual([])
  current = { ...current, permissions: current.permissions!.map(item => ({ ...item, app_status: "missing" })) }
  await check()
  fireEvent.click(await screen.findByRole("button", { name: "收起" }))
  first.unmount()
  current = { ...current, connection_id: "connection-2" }
  render(<DeviceConnection {...props} />)
  expect(await screen.findByRole("button", { name: "收起" })).toBeTruthy()
  localStorage.clear()
})

it.each([false, true])("finishes the initial recommended selection returned by SW instead of the robot bootstrap (%s)", async autoAuthorize => {
  const personal = [
    capability("user_search", "搜索本人消息", { identity: "user" }),
    capability("user_read_p2p", "读取本人私聊", { identity: "user" }),
    capability("user_read_group", "读取本人群聊", { identity: "user" }),
  ]
  const robotIDs = [bot.id, receive.id]
  const recommendedIDs = [...robotIDs, ...personal.map(item => item.id)]
  let current = disconnected({ activation_pending: false, capabilities: [bot, receive, ...personal] })
  const perform = vi.fn(async (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => {
    if (action === "authorize") current = disconnected({
      phase: "app", activation_pending: true, capabilities: [bot, receive], selected_capabilities: robotIDs,
      authorization_url: "https://open.feishu.cn/page/cli?user_code=initial-recommended",
    })
    if (action === "poll") current = view({
      activation_pending: true, enabled: false, capabilities: [bot, receive, ...personal],
      selected_capabilities: recommendedIDs, user_authorized: true,
    })
    // SW's finish replaces its selection, so forwarding only the bootstrap
    // reproduces the deployed failure despite all personal scopes being granted.
    if (action === "finish") current = { ...current, activation_pending: false, enabled: options?.enable, selected_capabilities: options?.capabilities }
    if (action === "bind") current = { ...current, subscription_state: "enabled" }
    return current
  })
  render(<DeviceConnection read={async () => current} act={perform} autoAuthorize={autoAuthorize} onChanged={async () => {}} bindDelivery />)
  if (!autoAuthorize) await open("连接飞书")
  await screen.findByTitle("飞书授权二维码")
  expect(perform.mock.calls[0]).toEqual(["authorize", { capabilities: robotIDs }])
  await open("我已完成授权")
  expect(perform).toHaveBeenCalledWith("finish", { capabilities: recommendedIDs, enable: true })
  expect(current.selected_capabilities).toEqual(recommendedIDs)
  expect(current.subscription_state).toBe("enabled")
})

it("preserves SW's recommended personal capabilities even when an unassociated connection reports activation_pending=false", async () => {
  const personal = [
    capability("user_search", "搜索本人消息", { identity: "user" }),
    capability("user_read_p2p", "读取本人私聊", { identity: "user" }),
    capability("user_read_group", "读取本人群聊", { identity: "user" }),
  ]
  const robotIDs = [bot.id, receive.id]
  const recommendedIDs = [...robotIDs, ...personal.map(item => item.id)]
  let current = disconnected({ connection_id: "abandoned-connection", app_id: "", activation_pending: false, capabilities: [bot, receive, ...personal], selected_capabilities: recommendedIDs })
  const perform = vi.fn(async (action: ConnectorAuthorizationAction, options?: ConnectorAuthorizationOptions) => {
    if (action === "authorize") current = disconnected({
      connection_id: "abandoned-connection", app_id: "", phase: "app", activation_pending: false,
      capabilities: [bot, receive], selected_capabilities: recommendedIDs,
      authorization_url: "https://open.feishu.cn/page/cli?user_code=abandoned-resume",
    })
    if (action === "poll") current = view({
      connection_id: "abandoned-connection", activation_pending: false, enabled: false,
      capabilities: [bot, receive, ...personal], selected_capabilities: recommendedIDs, user_authorized: true,
    })
    if (action === "finish") current = { ...current, activation_pending: false, enabled: options?.enable, selected_capabilities: options?.capabilities }
    if (action === "bind") current = { ...current, subscription_state: "enabled" }
    return current
  })
  render(<DeviceConnection read={async () => current} act={perform} onChanged={async () => {}} bindDelivery />)
  await open("连接飞书")
  await screen.findByTitle("飞书授权二维码")
  expect(perform.mock.calls[0]).toEqual(["authorize", { capabilities: robotIDs }])
  await open("我已完成授权")
  expect(perform).toHaveBeenCalledWith("finish", { capabilities: recommendedIDs, enable: false })
  expect(current.selected_capabilities).toEqual(recommendedIDs)
})

it.each([true,false])('多能力授权保留所有卡片能力，恢复已有链接=%s',async restored=>{
 const current=view({phase:'user',selected_capabilities:[receive.id],authorization_url:'https://accounts.feishu.cn/oauth?code=combined',expires_at:Date.now()/1000+600,authorization_result:{status:'waiting',mode:'automatic',capabilities:[bot.id,user.id],missing_permissions:[],next_action:''}})
 const perform=vi.fn(async(action:ConnectorAuthorizationAction,_options?:ConnectorAuthorizationOptions)=>action==='authorize'?current:({...current,phase:'ready' as const,authorization_url:undefined,authorization_result:{...current.authorization_result!,status:'complete' as const}}))
 render(<DeviceConnection read={async()=>restored?current:view({selected_capabilities:[receive.id]})} act={perform} authorizationCapabilities={[user.id]} onChanged={async()=>{}} />)
 const link=await screen.findByRole('link',{name:'打开飞书授权页面'})
 expect(link.getAttribute('href')).toContain('code=combined')
 if(restored)expect(perform).not.toHaveBeenCalled()
 else expect(perform).toHaveBeenCalledExactlyOnceWith('authorize',{capabilities:[user.id]})
 await open('我已完成授权')
 const finished=perform.mock.calls.find(call=>call[0]==='finish')?.[1]
 expect(finished?.enable).toBe(true)
 expect(new Set(finished?.capabilities)).toEqual(new Set([receive.id,bot.id,user.id]))
})


it.each([
  { covered: true, mode: "automatic" }, { covered: false, mode: "automatic" },
  { covered: true, mode: "manual" }, { covered: false, mode: "manual" },
] as const)("过期旧授权不会阻止本次卡片开始，覆盖=$covered 模式=$mode", async ({ covered, mode }) => {
  const old = view({ phase: "permissions", expires_at: 1, authorization_url: "https://open.feishu.cn/page/launcher?user_code=expired", authorization_result: { status: "waiting", mode, capabilities: [covered ? user.id : bot.id], missing_permissions: [], next_action: "" } })
  const current = view({ phase: "user", expires_at: Date.now() / 1000 + 600, authorization_url: "https://accounts.feishu.cn/oauth?user_code=new", authorization_result: { status: "waiting", mode: "automatic", capabilities: [user.id], missing_permissions: [], next_action: "" } })
  const perform = vi.fn(async () => current)
  render(<DeviceConnection read={async () => old} act={perform} authorizationCapabilities={[user.id]} onChanged={async () => {}} />)
  await screen.findByTitle("飞书授权二维码")
  expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", { capabilities: [user.id] })
})

it("读取请求没有返回时给出重试出口，重试可以开始本次授权", async () => {
  vi.useFakeTimers()
  try {
    let resolveOld!: (value: ConnectorAuthorization) => void
    const read = vi.fn().mockImplementationOnce(() => new Promise<ConnectorAuthorization>(resolve => { resolveOld = resolve })).mockResolvedValue(view())
    const perform = vi.fn(async () => view({ phase: "user", authorization_url: "https://accounts.feishu.cn/oauth?user_code=retry", authorization_result: { status: "waiting", mode: "automatic", capabilities: [user.id], missing_permissions: [], next_action: "" } }))
    render(<DeviceConnection read={read} act={perform} authorizationCapabilities={[user.id]} onChanged={async () => {}} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(screen.queryByText("正在读取飞书连接…")).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重新读取连接" })) })
    expect(screen.getByTitle("飞书授权二维码")).toBeTruthy()
    await act(async () => { resolveOld(disconnected()) })
    expect(screen.getByTitle("飞书授权二维码")).toBeTruthy()
    expect(perform).toHaveBeenCalledExactlyOnceWith("authorize", { capabilities: [user.id] })
  } finally { vi.useRealTimers() }
})
