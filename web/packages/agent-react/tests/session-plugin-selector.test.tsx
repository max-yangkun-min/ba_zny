import type { BladeClient, SessionPlugin, SessionPluginConfigState } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SessionPluginSelector } from "../src/components/SessionPluginSelector"

const DIALECT = "https://json-schema.org/draft/2020-12/schema"

function configState(overrides: Partial<SessionPluginConfigState> = {}): SessionPluginConfigState {
  return {
    state: "required",
    reason: null,
    schema: {
      $schema: DIALECT,
      type: "object",
      required: ["token"],
      properties: { token: { title: "访问令牌", type: "string", writeOnly: true } },
    },
    values: {},
    write_only: [],
    revision: null,
    errors: [],
    ...overrides,
  }
}

const plugin: SessionPlugin = { name: "demo", installed: true, active: false, projected: false, status: "not_prepared" }

/**
 * 手动控制一个 Promise 何时结束。
 *
 * 不用 `Promise.withResolvers`：本包的 tsconfig lib 还没到 es2024，
 * 类型检查过不去，而这里需要的只是"晚点再 resolve"。
 */
function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/**
 * 按顺序记录「准备配置」与「提交激活」两个调用，用来证明启用是配置前置的：
 * 缺配置时永远不会出现 activation(true)。
 */
function clientWith(overrides: Record<string, unknown>) {
  const prepareSessionPluginConfig = vi.fn().mockResolvedValue({
    plugin: "demo",
    config: configState({ state: "not_required" }),
  })
  return {
    client: {
      sessions: {
        prepareSessionPluginConfig,
        getSessionPluginConfig: vi.fn().mockResolvedValue({ plugin: "demo", config: configState() }),
        ...overrides,
      },
      plugins: { catalog: vi.fn().mockRejectedValue(new Error("no catalog")) },
    } as unknown as BladeClient,
    prepareSessionPluginConfig,
  }
}

async function openSelector(client: BladeClient) {
  render(<SessionPluginSelector client={client} sessionId="s1" />)
  fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
}

describe("SessionPluginSelector", () => {
  it("先准备配置、再提交激活，两件事有先后", async () => {
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValue({ plugin: { name: "demo", active: true, status: "valid", reason: null } })
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    fireEvent.click(await screen.findByRole("switch", { name: "demo 启用" }))

    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true))
    expect(prepareSessionPluginConfig).toHaveBeenCalledWith("s1", "demo")
    expect(prepareSessionPluginConfig.mock.invocationCallOrder[0]).toBeLessThan(
      setSessionPluginActivation.mock.invocationCallOrder[0],
    )
  })

  it("缺配置时先弹表单，服务端在保存前拿不到 activation", async () => {
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValue({ plugin: { name: "demo", active: true, status: "valid", reason: null } })
    const updateSessionPluginConfig = vi.fn().mockResolvedValue({
      plugin: "demo",
      config: configState({ state: "configured", revision: "sha256:1" }),
    })
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({
        plugins: [{ ...plugin, config: "unchecked" }],
      }),
      setSessionPluginActivation,
      updateSessionPluginConfig,
    })
    prepareSessionPluginConfig.mockResolvedValue({ plugin: "demo", config: configState() })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)

    // 配置还没填：一次 activation 都没发生，而且此时开关不会停在「已启用」。
    fireEvent.change(await screen.findByLabelText("访问令牌"), { target: { value: "t-1" } })
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(toggle.getAttribute("aria-checked")).toBe("false")

    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(1))
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true)
  })

  it("取消配置就是放弃这次启用：不提交 activation，开关保持关闭", async () => {
    const setSessionPluginActivation = vi.fn()
    const updateSessionPluginConfig = vi.fn()
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [{ ...plugin, config: "unchecked" }] }),
      setSessionPluginActivation,
      updateSessionPluginConfig,
    })
    prepareSessionPluginConfig.mockResolvedValue({ plugin: "demo", config: configState() })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)
    await screen.findByLabelText("访问令牌")
    fireEvent.click(screen.getByRole("button", { name: "取消" }))

    await waitFor(() => expect(screen.queryByLabelText("访问令牌")).toBeNull())
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(updateSessionPluginConfig).not.toHaveBeenCalled()
    expect(toggle.getAttribute("aria-checked")).toBe("false")
  })

  it("准备失败时不提交 activation，并给出重试", async () => {
    const setSessionPluginActivation = vi.fn()
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })
    prepareSessionPluginConfig.mockRejectedValue(new Error("package unavailable"))

    await openSelector(client)
    fireEvent.click(await screen.findByRole("switch", { name: "demo 启用" }))

    await screen.findByText("操作未完成，请重试")
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(screen.getByRole("switch", { name: "demo 启用" }).getAttribute("aria-checked")).toBe("false")
  })

  it("慢准备期间可以取消，迟到的准备结果不会把插件打开", async () => {
    const gate = deferred<unknown>()
    const setSessionPluginActivation = vi.fn()
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })
    prepareSessionPluginConfig.mockReturnValue(gate.promise)

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)
    // 意图已经表达：开关先显示为待启用，转圈表示正在准备。
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("false")

    await act(async () => {
      gate.resolve({ plugin: "demo", config: configState({ state: "not_required" }) })
      await gate.promise
    })
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(toggle.getAttribute("aria-checked")).toBe("false")
  })

  it("慢激活期间仍可取消，旧响应不会覆盖取消", async () => {
    const activating = deferred<unknown>()
    const deactivating = deferred<unknown>()
    const setSessionPluginActivation = vi
      .fn()
      .mockReturnValueOnce(activating.promise)
      .mockReturnValueOnce(deactivating.promise)
    const { client } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(1))
    fireEvent.click(toggle)

    await act(async () => { deactivating.resolve({ plugin: { ...plugin, active: false } }); await deactivating.promise })
    await act(async () => { activating.resolve({ plugin: { ...plugin, active: true } }); await activating.promise })
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(1, "s1", "demo", true)
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(2, "s1", "demo", false)
  })

  it("旧激活先返回时才补一次撤回，最新意图落地后不重复提交", async () => {
    const activating = deferred<unknown>()
    const deactivating = deferred<unknown>()
    const reconciling = deferred<unknown>()
    const setSessionPluginActivation = vi.fn()
      .mockReturnValueOnce(activating.promise)
      .mockReturnValueOnce(deactivating.promise)
      .mockReturnValueOnce(reconciling.promise)
    const { client } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(1))
    fireEvent.click(toggle)

    // 更早的 activation(true) 先回来：服务端此刻停在一个用户已经放弃的状态，
    // 必须把最新意图再提交一次。
    await act(async () => { activating.resolve({ plugin: { ...plugin, active: true } }); await activating.promise })
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(3))
    expect(setSessionPluginActivation).toHaveBeenLastCalledWith("s1", "demo", false)

    await act(async () => { deactivating.resolve({ plugin: { ...plugin, active: false } }); await deactivating.promise })
    await act(async () => { reconciling.resolve({ plugin: { ...plugin, active: false } }); await reconciling.promise })
    expect(toggle.getAttribute("aria-checked")).toBe("false")
  })

  it("取消的响应先落地时，不重复提交同一次意图", async () => {
    const activating = deferred<unknown>()
    const deactivating = deferred<unknown>()
    const setSessionPluginActivation = vi.fn()
      .mockReturnValueOnce(activating.promise)
      .mockReturnValueOnce(deactivating.promise)
    const { client } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    fireEvent.click(toggle)
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(1))
    fireEvent.click(toggle)

    await act(async () => { deactivating.resolve({ plugin: { ...plugin, active: false } }); await deactivating.promise })
    await act(async () => { activating.resolve({ plugin: { ...plugin, active: true } }); await activating.promise })
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(1, "s1", "demo", true)
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(2, "s1", "demo", false)
    expect(setSessionPluginActivation).toHaveBeenCalledTimes(2)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
  })

  it("停用不需要准备配置，直接提交", async () => {
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValue({ plugin: { name: "demo", active: false, status: "not_prepared", reason: null } })
    const { client, prepareSessionPluginConfig } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [{ ...plugin, active: true, status: "valid" }] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
    fireEvent.click(toggle)

    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", false))
    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
  })

  it("列表用显示名，开关仍然按技术 ID 生效", async () => {
    const listed: SessionPlugin = { ...plugin, display_name: "客户系统", icon: null }
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValue({ plugin: { name: "demo", active: true, status: "valid", reason: null } })
    const { client } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [listed] }),
      setSessionPluginActivation,
    })

    await openSelector(client)
    expect(await screen.findByText("客户系统")).toBeTruthy()
    expect(screen.queryByText("demo")).toBeNull()
    expect(screen.getByTitle("客户系统")).toBeTruthy()
    fireEvent.click(screen.getByRole("switch", { name: "客户系统 启用" }))
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true))
  })

  it("没有显示名时回退技术 ID", async () => {
    const { client } = clientWith({ listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }) })
    await openSelector(client)
    expect(await screen.findByText("demo")).toBeTruthy()
  })

  it("展开才查询；列表失败后保留已提交的选择与重试入口", async () => {
    const listSessionPlugins = vi
      .fn()
      .mockResolvedValueOnce({ plugins: [plugin] })
      .mockRejectedValue(new Error("BH offline"))
    const setSessionPluginActivation = vi
      .fn()
      .mockResolvedValue({ plugin: { name: "demo", active: true, status: "error", reason: "插件暂不可用" } })
    const { client } = clientWith({ listSessionPlugins, setSessionPluginActivation })

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    expect(listSessionPlugins).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    fireEvent.click(await screen.findByRole("switch", { name: "demo 启用" }))
    await screen.findByText("插件列表暂不可用，点击重试")
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true)
    expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy()
  })

  it("切换会话后不采用旧列表的晚到结果", async () => {
    const first = deferred<{ plugins: SessionPlugin[] }>()
    const listSessionPlugins = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ plugins: [plugin] })
    const { client } = clientWith({ listSessionPlugins })

    const { rerender } = render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    rerender(<SessionPluginSelector client={client} sessionId="s2" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const toggle = await screen.findByRole("switch", { name: "demo 启用" })
    await act(async () => { first.resolve({ plugins: [{ ...plugin, active: true }] }); await first.promise })
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"))
  })

  it("已运行的插件保存配置不会顺手重新激活", async () => {
    const setSessionPluginActivation = vi.fn()
    const updateSessionPluginConfig = vi.fn().mockResolvedValue({
      plugin: "demo",
      config: configState({ state: "configured", revision: "sha256:2" }),
    })
    const { client } = clientWith({
      listSessionPlugins: vi.fn().mockResolvedValue({
        plugins: [{ ...plugin, active: true, status: "valid", config: "configured" }],
      }),
      setSessionPluginActivation,
      updateSessionPluginConfig,
    })

    await openSelector(client)
    fireEvent.click(await screen.findByRole("button", { name: "配置" }))
    fireEvent.change(await screen.findByLabelText("访问令牌"), { target: { value: "t-2" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    await waitFor(() => expect(updateSessionPluginConfig).toHaveBeenCalledTimes(1))
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(await screen.findByText("配置已保存")).toBeTruthy()
  })
})
