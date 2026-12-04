import { type AccountConnector, BladeClient, type PluginCatalogEntry, type SessionPlugin } from "@blade-hq/agent-client/internal"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ConnectorPanel } from "../src/components/ConnectorPanel"

const catalog: PluginCatalogEntry[] = [
  { name: "demo-login", display_name: "示例登录", icon: null, installed: true },
  { name: "crm-a", display_name: null, icon: null, installed: true },
]

const plugins: SessionPlugin[] = [
  { name: "demo-login", display_name: "示例登录", icon: null, installed: true, active: false, projected: false, status: "not_prepared", config: "unchecked" },
]

function clientWith(overrides: Record<string, unknown>, catalogImpl?: () => Promise<{ plugins: PluginCatalogEntry[] }>) {
  const client = new BladeClient({ baseUrl: "https://first.test", tokenStorage: "memory" })
  vi.spyOn(client, "jsonFromInit").mockImplementation(catalogImpl ?? (async () => ({ plugins: catalog })))
  Object.assign(client.sessions, { listSessionPlugins: vi.fn().mockResolvedValue({ plugins, sync_version: 1, sync_pending: false }), ...overrides })
  Object.assign(client.connectors, { list: vi.fn().mockResolvedValue({ connectors: [] }), listForSession: vi.fn().mockResolvedValue({ connectors: [] }) })
  return client
}

describe("ConnectorPanel 首页（没有 sessionId）", () => {
  it("开关措辞是「待选」而不是「启用」，并说明发送时才生效", async () => {
    const client = clientWith({})
    render(<ConnectorPanel client={client} sessionId={null} pendingPlugins={[]} onPendingPluginsChange={vi.fn()} />)

    await screen.findByRole("switch", { name: "示例登录 待选" })
    expect(screen.getByText("先选中，发送这条消息时会一并启用")).toBeTruthy()
    expect(screen.queryByRole("switch", { name: "示例登录 启用" })).toBeNull()
  })

  it("会话内同一行的开关措辞是「启用」", async () => {
    const client = clientWith({})
    render(<ConnectorPanel client={client} sessionId="s1" />)

    expect(await screen.findByRole("switch", { name: "示例登录 启用" })).toBeTruthy()
  })

  it("开关只记下待选，不调用任何会话接口", async () => {
    const listSessionPlugins = vi.fn()
    const setSessionPluginActivation = vi.fn()
    const prepareSessionPluginConfig = vi.fn()
    const client = clientWith({ listSessionPlugins, setSessionPluginActivation, prepareSessionPluginConfig })
    const onChange = vi.fn()

    render(<ConnectorPanel client={client} sessionId={null} pendingPlugins={[]} onPendingPluginsChange={onChange} />)
    fireEvent.click(await screen.findByRole("switch", { name: "示例登录 待选" }))

    expect(onChange).toHaveBeenCalledWith([
      { name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" },
    ])
    expect(listSessionPlugins).not.toHaveBeenCalled()
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
  })

  it("已选中的待选项显示为已选，取消后从待选里移除", async () => {
    const client = clientWith({})
    const onChange = vi.fn()

    render(
      <ConnectorPanel
        client={client}
        sessionId={null}
        pendingPlugins={[{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }]}
        onPendingPluginsChange={onChange}
      />,
    )
    const toggle = await screen.findByRole("switch", { name: "示例登录 待选" })
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith([])
  })

  it("没有显示名时用技术 ID，未安装的插件开关不可用", async () => {
    const client = clientWith({}, () => Promise.resolve({
      plugins: [
        ...catalog,
        { name: "not-installed", display_name: "装不上", icon: null, installed: false },
      ],
    }))
    render(<ConnectorPanel client={client} sessionId={null} />)

    expect(await screen.findByText("crm-a")).toBeTruthy()
    expect(screen.getByRole("switch", { name: "crm-a 待选" })).toBeTruthy()
    expect(screen.getByRole("switch", { name: "装不上 待选" }).hasAttribute("disabled")).toBe(true)
  })

  it("目录读取失败给出重试入口，不是伪装成没有插件", async () => {
    const catalogFn = vi.fn()
      .mockRejectedValueOnce(new Error("hub down"))
      .mockResolvedValue({ plugins: catalog })
    const client = clientWith({}, catalogFn as unknown as () => Promise<{ plugins: PluginCatalogEntry[] }>)

    render(<ConnectorPanel client={client} sessionId={null} />)
    const retry = await screen.findByRole("button", { name: "插件列表暂不可用，点击重试" })
    fireEvent.click(retry)
    expect(await screen.findByText("示例登录")).toBeTruthy()
  })

  it("待选开关不可用时的说明会显示出来，而不是静默禁用", async () => {
    const client = clientWith({})
    render(
      <ConnectorPanel
        client={client}
        sessionId={null}
        pendingPlugins={[]}
        pendingDisabledReason="软件工厂会先启动项目，本次用不了待选插件"
      />,
    )
    expect(await screen.findByText("软件工厂会先启动项目，本次用不了待选插件")).toBeTruthy()
  })
})

describe("ConnectorPanel 会话内", () => {
  it("展开时读取会话插件，开关走配置前置的启用链路", async () => {
    const prepareSessionPluginConfig = vi.fn().mockResolvedValue({
      plugin: "demo-login",
      config: { state: "not_required", reason: null, schema: null, values: {}, write_only: [], revision: null, errors: [] },
    })
    const setSessionPluginActivation = vi.fn().mockResolvedValue({ plugin: { name: "demo-login", active: true, status: "valid", reason: null }, sync_version: 1 })
    const client = clientWith({ setSessionPluginActivation, prepareSessionPluginConfig })

    render(<ConnectorPanel client={client} sessionId="s1" />)
    const listSessionPlugins = (client.sessions.listSessionPlugins as ReturnType<typeof vi.fn>)
    await waitFor(() => expect(listSessionPlugins).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole("switch", { name: "示例登录 启用" }))

    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo-login", true))
    expect(prepareSessionPluginConfig.mock.invocationCallOrder[0]).toBeLessThan(
      setSessionPluginActivation.mock.invocationCallOrder[0],
    )
  })

  it("宿主没给搜索框输入时也能按名称过滤本地面板", async () => {
    const client = clientWith({}, () => Promise.resolve({ plugins: [...catalog, { name: "zeta", display_name: "泽塔", icon: null, installed: true }] }))
    const onChange = vi.fn()
    render(<ConnectorPanel client={client} sessionId={null} pendingPlugins={[]} onPendingPluginsChange={onChange} />)

    const search = await screen.findByLabelText("搜索连接器和插件")
    fireEvent.change(search, { target: { value: "泽" } })
    await act(async () => {})
    expect(screen.getByRole("switch", { name: "泽塔 待选" })).toBeTruthy()
    expect(screen.queryByRole("switch", { name: "示例登录 待选" })).toBeNull()
  })
})

it("普通商店插件即使声明 connector 扩展也保留普通选择入口",async()=>{
 const client=clientWith({},async()=>({plugins:[{name:"connector.crm",display_name:"商店客户系统",icon:null,installed:true,connector:true}]}))
 render(<ConnectorPanel client={client} sessionId={null} pendingPlugins={[]} onPendingPluginsChange={vi.fn()} />)
 expect(await screen.findByRole("switch",{name:"商店客户系统 待选"})).toBeTruthy()
})


it.each([null, "s1"])("待选及会话已启用连接器保留包图标（session=%s）", async (sessionId) => {
  const icon = "data:image/png;base64,iVBORw0KGgo="
  const item = { name: "connector.builtin.github", display_name: "GitHub", icon, description: "代码仓库", source: "builtin", operations: 25, active: true, connection: { status: "connected", revision: 1, account_label: "octocat", verified_at: "" } }
  const client = clientWith({})
  vi.mocked(client.connectors.list).mockResolvedValue({ connectors: [item] } as never)
  vi.mocked(client.connectors.listForSession).mockResolvedValue({ connectors: [item] } as never)
  const onSelectedChange = vi.fn()
  const onPendingPluginsChange = vi.fn()
  render(<ConnectorPanel client={client} sessionId={sessionId} onSelectedChange={onSelectedChange} onPendingPluginsChange={onPendingPluginsChange} />)
  if (sessionId) {
    await waitFor(() => expect(onSelectedChange).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ name: item.name, icon })])))
  } else {
    fireEvent.click(await screen.findByRole("button", { name: "使用" }))
    await waitFor(() => expect(onPendingPluginsChange).toHaveBeenCalledWith([expect.objectContaining({ name: item.name, icon })]))
  }
})

it("mounted panel follows the current server and ignores late catalog responses", async () => {
  let finish!: (value: { plugins: PluginCatalogEntry[] }) => void
  const late = new Promise<{ plugins: PluginCatalogEntry[] }>(resolve => { finish = resolve })
  const client = clientWith({}, vi.fn().mockResolvedValueOnce({ plugins: catalog })
    .mockReturnValueOnce(late).mockResolvedValue({ plugins: [{ ...catalog[0], name: "second", display_name: "新服务" }] }))
  render(<ConnectorPanel client={client} sessionId={null} pendingPlugins={[]} />)
  await screen.findByRole("switch", { name: "示例登录 待选" })
  const old = client.plugins.catalog()
  act(() => client.setBaseUrl("https://second.test"))
  await screen.findByRole("switch", { name: "新服务 待选" })
  await act(async () => { finish({ plugins: catalog }); await old })
  expect(screen.queryByRole("switch", { name: "示例登录 待选" })).toBeNull()
})

it("only searches services and plugins, and reports one empty result", async () => {
  const client = clientWith({}, async () => ({
    plugins: [{ name: "doc-review", display_name: "公文校对", icon: null, installed: true }],
  }))
  const feishu: AccountConnector = {
    name: "connector.builtin.feishu", display_name: "飞书", description: "协作办公",
    source: "builtin", operations: 1, available: true, active: false,
    connection: { status: "disconnected", revision: 0, account_label: "", verified_at: "" },
  }
  vi.mocked(client.connectors.list).mockResolvedValue({ connectors: [feishu] })
  const manage = vi.fn()
  render(<ConnectorPanel client={client} sessionId={null} onManageConnectors={manage} />)
  expect(await screen.findByRole("switch", { name: "公文校对 待选" })).toBeTruthy()
  expect(await screen.findAllByText("飞书")).toHaveLength(1)
  expect(screen.queryByText("电脑")).toBeNull()
  expect(screen.queryByText("手机")).toBeNull()
  expect(screen.queryByText("外部账号")).toBeNull()
  const search = screen.getByRole("textbox", { name: "搜索连接器和插件" })
  fireEvent.change(search, { target: { value: "公文" } })
  expect(screen.getByText("公文校对")).toBeTruthy()
  expect(screen.queryByText("飞书")).toBeNull()
  fireEvent.change(search, { target: { value: "飞书" } })
  expect(screen.getByText("飞书")).toBeTruthy()
  expect(screen.queryByText("公文校对")).toBeNull()
  fireEvent.change(search, { target: { value: "无此条目" } })
  expect(screen.getByText("没有匹配的连接器或插件")).toBeTruthy()
  expect(screen.queryByText("没有匹配的连接器")).toBeNull()
  expect(screen.queryByText("没有匹配的插件")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "管理连接器" }))
  expect(manage).toHaveBeenCalledOnce()
})
