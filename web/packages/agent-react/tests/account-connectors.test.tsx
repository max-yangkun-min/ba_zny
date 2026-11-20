import type { AccountConnector, BladeClient } from "@blade-hq/agent-client/internal"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { AccountConnectors } from "../src/components/AccountConnectors"

const items: AccountConnector[] = [
  { name: "connector.builtin.erpnext", display_name: "ERPNext", description: "查询采购订单", source: "builtin", operations: 1, active: false, connection: { status: "connected", revision: 1, account_label: "Alice", verified_at: "" } },
  { name: "connector.personal.crm", display_name: "我的客户系统", description: "查询客户", source: "personal", operations: 0, active: false, connection: { status: "disconnected", revision: 0, account_label: "", verified_at: "" } },
]

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", "") }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open") }
})

describe("沙盒与内置连接器共用列表", () => {
  it("网页登录通过按钮打开浮层，页面卡住时也能手动返回并刷新列表", async () => {
    const read = vi.fn()
    const item = { ...items[1], display_name: "豆瓣电影", authorization: { type: "browser", url: "https://accounts.example/login" } }
    const client = { connectors: { list: vi.fn().mockResolvedValue({ connectors: [item] }), read, browserAuthorizationUrl: vi.fn().mockReturnValue("https://blade.example/connector-auth/connector.personal.douban"), bindBrowserAuthorizationFrame: (frame: HTMLIFrameElement) => { frame.src="https://blade.example/connector-auth/connector.personal.douban?embedded=1"; return ()=>{} } } } as unknown as BladeClient
    render(<AccountConnectors client={client} catalog />)
    fireEvent.click(await screen.findByRole("button", { name: "连接" }))
    expect(screen.getByRole("dialog", { name: "连接 豆瓣电影" })).toBeTruthy()
    expect(screen.getByTitle("豆瓣电影登录页面").getAttribute("src")).toBe("https://blade.example/connector-auth/connector.personal.douban?embedded=1")
    expect(read).not.toHaveBeenCalled()
    expect(screen.queryByRole("link")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "返回连接器" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    await waitFor(() => expect(client.connectors.list).toHaveBeenCalledTimes(2))
  })
  it("只接受当前登录子页面的关闭通知，成功返回时刷新连接状态", async () => {
    const item = { ...items[1], authorization: { type: "browser", url: "https://accounts.example/login" } }
    const list = vi.fn().mockResolvedValue({ connectors: [item] })
    const client = { connectors: { list, browserAuthorizationUrl: () => "https://blade.example/connector-auth/crm", bindBrowserAuthorizationFrame: () => ()=>{} } } as unknown as BladeClient
    render(<AccountConnectors client={client} catalog />)
    fireEvent.click(await screen.findByRole("button", { name: "连接" }))
    const frame = screen.getByTitle("我的客户系统登录页面") as HTMLIFrameElement
    const data = { type: "blade:connector-auth-close" }
    fireEvent(window, new MessageEvent("message", { origin: "https://other.example", source: frame.contentWindow, data }))
    fireEvent(window, new MessageEvent("message", { origin: "https://blade.example", source: window, data }))
    expect(screen.getByRole("dialog")).toBeTruthy()
    fireEvent(window, new MessageEvent("message", { origin: "https://blade.example", source: frame.contentWindow, data }))
    expect(screen.queryByRole("dialog")).toBeNull()
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  })
  it.each([true,false])("browser management has authenticated rules in catalog/shared chat (catalog=%s)",async(catalog)=>{
    const item={...items[1],operations:1,connection:{...items[1].connection,status:"connected" as const},authorization:{type:"browser" as const,url:"https://accounts.example/login"}}
    const rules={groups:[{id:"send",label:"发送消息",description:"发送",default:"allow" as const,current:"allow" as const,tools:["message_send"],tool_details:[{name:"message_send",label:"发送消息"}]}]}
    const readRules=vi.fn().mockResolvedValue(rules)
    const updateRules=vi.fn().mockResolvedValue({groups:[{...rules.groups[0],current:"off"}]})
    const client={connectors:{list:vi.fn().mockResolvedValue({connectors:[item]}),listForSession:vi.fn().mockResolvedValue({connectors:[item]}),rules:readRules,updateRules,browserAuthorizationUrl:()=>"https://blade.example/connector-auth/crm",bindBrowserAuthorizationFrame:()=>()=>{}}} as unknown as BladeClient
    render(<AccountConnectors client={client} catalog={catalog} sessionId={catalog?null:"shared-chat"} />)
    fireEvent.click(await screen.findByRole("button",{name:"管理连接"}))
    fireEvent.click(await screen.findByRole("switch",{name:"发送消息：启用"}))
    await waitFor(()=>expect(updateRules).toHaveBeenCalledWith(item.name,{send:"off"}))
    expect(readRules).toHaveBeenCalledWith(item.name)
    expect(screen.getByRole("switch",{name:"发送消息：关闭"}).getAttribute("aria-checked")).toBe("false")
  })
  it("首页展示来源，点击连接后才读取认证表单", async () => {
    const read = vi.fn().mockResolvedValue({ name: items[1].name, connection: items[1].connection, config: { state: "configured", schema: { type: "object", properties: { token: { type: "string", title: "访问密钥", writeOnly: true } } }, values: {}, write_only: [], errors: [], reason: null, revision: null, auth_status: "ready", global_ready: true } })
    const client = { connectors: { list: vi.fn().mockResolvedValue({ connectors: items }), read } } as unknown as BladeClient
    render(<AccountConnectors client={client} catalog />)
    expect(await screen.findByText("我的客户系统")).toBeTruthy()
    expect(screen.getByText("内置")).toBeTruthy()
    expect(screen.getByText("我创建的")).toBeTruthy()
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: /^连接$/ }))
    expect(await screen.findByRole("dialog", { name: "连接 我的客户系统" })).toBeTruthy()
    await waitFor(() => expect(read).toHaveBeenCalledWith(items[1].name, expect.objectContaining({ signal: expect.any(AbortSignal) })))
    expect(await screen.findByLabelText("访问密钥", {}, { timeout: 5000 })).toBeTruthy()
  })

  it("插座菜单读取当前对话的启用状态并可停用", async () => {
    const listForSession = vi.fn().mockResolvedValue({ connectors: [{ ...items[0], active: true }] })
    const client = { connectors: { listForSession } } as unknown as BladeClient
    const onUse = vi.fn().mockResolvedValue(undefined)
    const selected = vi.fn()
    render(<AccountConnectors client={client} sessionId="chat-one" onUse={onUse} onSelectedChange={selected} />)
    fireEvent.click(await screen.findByRole("button", { name: "已启用" }))
    await waitFor(() => expect(onUse).toHaveBeenCalledWith(items[0].name, "ERPNext", false, null))
    expect(listForSession).toHaveBeenCalledWith("chat-one", expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(selected).toHaveBeenCalledWith([expect.objectContaining({ name: items[0].name, active: true })])
  })

  it("首页待选来自输入草稿，连接器列表失败显示重试", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ connectors: items })
    const client = { connectors: { list } } as unknown as BladeClient
    render(<AccountConnectors client={client} pending={new Set([items[0].name])} onUse={vi.fn()} />)
    fireEvent.click(await screen.findByRole("button", { name: "重试" }))
    expect(await screen.findByRole("button", { name: "已启用" })).toBeTruthy()
    expect(screen.queryByText("暂无连接器")).toBeNull()
  })

  it("登录失效且新包没有操作时仍可从对话停用", async () => {
    const expired = { ...items[0], active: true, operations: 0, connection: { ...items[0].connection, status: "auth_required" } }
    const client = { connectors: { listForSession: vi.fn().mockResolvedValue({ connectors: [expired] }) } } as unknown as BladeClient
    const onUse = vi.fn().mockResolvedValue(undefined)
    render(<AccountConnectors client={client} sessionId="chat-one" onUse={onUse} />)
    fireEvent.click(await screen.findByRole("button", { name: "已启用" }))
    await waitFor(() => expect(onUse).toHaveBeenCalledWith(items[0].name, "ERPNext", false, null))
    expect(screen.getByText("需要重新认证")).toBeTruthy()
  })
  it("独立管理页只允许修改个人连接器，删除前确认并刷新", async () => {
    const list = vi.fn().mockResolvedValueOnce({ connectors: items }).mockResolvedValue({ connectors: [items[0]] })
    const remove = vi.fn().mockResolvedValue({ name: items[1].name })
    const disconnect = vi.fn().mockResolvedValue({name:items[0].name,connection:{...items[0].connection,status:"disconnected"},config:{state:"not_required",schema:null,values:{},write_only:[],errors:[],reason:null,revision:null}})
    const edit = vi.fn()
    const read = vi.fn().mockResolvedValue({ name: items[0].name, connection: items[0].connection, config: { state: "not_required", schema: null, values: {}, write_only: [], errors: [], reason: null, revision: null } })
    const client = { connectors: { list, delete: remove, disconnect, read } } as unknown as BladeClient
    render(<AccountConnectors client={client} catalog manage onEdit={edit} />)
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }))
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ name: items[1].name }))
    expect(screen.getAllByRole("button", { name: "编辑" })).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "删除" }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(items[1].name))
    await waitFor(() => expect(screen.queryByText("我的客户系统")).toBeNull())
    fireEvent.click(screen.getByRole("button", { name: "管理连接" }))
    fireEvent.keyDown(await screen.findByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
    fireEvent.click(await screen.findByRole("menuitem", { name: "断开连接" }))
    expect(disconnect).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "断开连接" }))
    await waitFor(() => expect(disconnect).toHaveBeenCalledWith(items[0].name))
  })

})

it("首页已移除的待选连接器仍能取消", async () => {
 const onUse=vi.fn().mockResolvedValue(undefined)
 const client={connectors:{list:vi.fn().mockResolvedValue({connectors:[]})}} as unknown as BladeClient
 render(<AccountConnectors client={client} pending={new Set(["connector.personal.removed"])} onUse={onUse} />)
 fireEvent.click(await screen.findByRole("button",{name:"已启用"}))
 await waitFor(()=>expect(onUse).toHaveBeenCalledWith("connector.personal.removed","removed",false,null))
 expect(screen.getByRole("button",{name:"连接"}).hasAttribute("disabled")).toBe(true)
})
it("认证成功后的刷新失败不会重新显示登录表单",async()=>{
 const config={state:"not_required",schema:{type:"object",properties:{}},values:{},write_only:[],errors:[],reason:null,revision:null,auth_status:"ready",global_ready:true}
 const connected={name:items[1].name,config,connection:{...items[1].connection,status:"connected"}}
 const list=vi.fn().mockResolvedValueOnce({connectors:[items[1]]}).mockRejectedValue(new Error("refresh unavailable"))
 const connect=vi.fn().mockResolvedValue(connected)
 const client={connectors:{list,read:vi.fn().mockResolvedValue({...connected,connection:items[1].connection}),connect}} as unknown as BladeClient
 render(<AccountConnectors client={client} catalog />)
 fireEvent.click(await screen.findByRole("button",{name:"连接"}))
 fireEvent.click(await screen.findByRole("button",{name:"连接并验证"}))
 await screen.findByText(/已连接，但列表或对话状态未能刷新/)
 expect(screen.queryByRole("button",{name:"连接并验证"})).toBeNull()
 expect(connect).toHaveBeenCalledTimes(1)
})
it("过期的内置连接器仍可清除保存的凭据",async()=>{
 const disconnect=vi.fn().mockResolvedValue({name:items[0].name,connection:{...items[0].connection,status:"disconnected"},config:{state:"not_required",schema:null,values:{},write_only:[],errors:[],reason:null,revision:null}})
 const client={connectors:{list:vi.fn().mockResolvedValue({connectors:[{...items[0],connection:{...items[0].connection,status:"auth_required"}}]}),read:vi.fn().mockResolvedValue({name:items[0].name,connection:{...items[0].connection,status:"auth_required"},config:{state:"not_required",schema:null,values:{},write_only:[],errors:[],reason:null,revision:null}}),disconnect}} as unknown as BladeClient
 render(<AccountConnectors client={client} catalog manage />)
 fireEvent.click(await screen.findByRole("button",{name:"连接"}))
 fireEvent.keyDown(await screen.findByRole("button",{name:"更多操作"}),{key:"ArrowDown"})
 fireEvent.click(await screen.findByRole("menuitem",{name:"断开连接"}))
 expect(disconnect).not.toHaveBeenCalled()
 fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button",{name:"断开连接"}))
 await waitFor(()=>expect(disconnect).toHaveBeenCalledWith(items[0].name))
})

it.each([["qq-mail",true],["qq-mail",false],["netease-mail",true],["netease-mail",false]] as const)("%s 在设置与聊天共享入口直接填写邮箱（目录：%s）",async(slug,catalog)=>{
 const name=`connector.builtin.${slug}`
 const authorization=vi.fn().mockResolvedValue({provider:slug,phase:"authorization_required",connection_id:"mail-1",enabled:false,user_authorized:false,delivery_bound:false})
 const read=vi.fn()
 const authorize=vi.fn().mockResolvedValue({provider:slug,phase:"connected",connected:true,enabled:true,label:slug==="qq-mail"?"alice@qq.com":"alice@163.com",user_authorized:false,delivery_bound:false})
 const client={connectors:{list:vi.fn().mockResolvedValue({connectors:[{...items[1],name,authorization:{type:"managed",url:""}}]}),authorization,authorize,read}} as unknown as BladeClient
 render(<AccountConnectors client={client} catalog={catalog} />)
 fireEvent.click(await screen.findByRole("button",{name:"管理授权"}))
 await screen.findByLabelText("邮箱地址")
 expect(screen.getByLabelText("授权码")).toBeTruthy()
 expect(screen.queryByRole("link")).toBeNull()
 expect(authorization).toHaveBeenCalledWith(name)
 expect(read).not.toHaveBeenCalled()
 expect(screen.queryByRole("button",{name:"连接并验证"})).toBeNull()
 const email=slug==="qq-mail"?"alice@qq.com":"alice@163.com"
 fireEvent.change(screen.getByLabelText("邮箱地址"),{target:{value:email}})
 fireEvent.change(screen.getByLabelText("授权码"),{target:{value:"private-code"}})
 fireEvent.click(screen.getByRole("button",{name:"连接邮箱"}))
 await waitFor(()=>expect(authorize).toHaveBeenCalledExactlyOnceWith(name,"credentials",undefined,{expected_connection_id:"mail-1",email,authorization_code:"private-code"}))
})


it.each([true, false])("管理卡片和输入框连接器行显示包图标（catalog=%s）", async (catalog) => {
  const icon = "data:image/png;base64,iVBORw0KGgo="
  const item = { ...items[0], name: "connector.builtin.github", display_name: "GitHub", icon }
  const client = { connectors: { list: vi.fn().mockResolvedValue({ connectors: [item] }) } } as unknown as BladeClient
  const onUse = vi.fn().mockResolvedValue(undefined)
  const { container } = render(<AccountConnectors client={client} catalog={catalog} onUse={onUse} />)
  await screen.findByText("GitHub")
  expect(container.querySelector("img")?.getAttribute("src")).toBe(icon)
  fireEvent.click(screen.getByRole("button", { name: "使用" }))
  await waitFor(() => expect(onUse).toHaveBeenCalledWith(item.name, "GitHub", true, icon))
})

it.each([true, false])("连接按钮尺寸匹配所在入口（catalog=%s）", async (catalog) => {
  const item = { ...items[1], source: "builtin" }
  const client = { connectors: { list: vi.fn().mockResolvedValue({ connectors: [item] }) } } as unknown as BladeClient
  render(<AccountConnectors client={client} catalog={catalog} />)
  const button = await screen.findByRole("button", { name: "连接" })

  expect(button.classList.contains(catalog ? "h-8" : "h-6")).toBe(true)
  expect(button.classList.contains("bg-[hsl(var(--primary))]")).toBe(catalog)
  expect(Boolean(screen.queryByText("内置"))).toBe(catalog)
})
