import type { BladeClient, SessionPlugin } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SessionPluginSelector } from "../src/components/SessionPluginSelector"

const plugin: SessionPlugin = { name: "demo", installed: true, active: false, projected: false, status: "not_prepared" }

describe("SessionPluginSelector", () => {
  it("列表用显示名配图标，勾选仍然按技术 ID 生效", async () => {
    const listed: SessionPlugin = { ...plugin, display_name: "客户系统", icon: null }
    const listSessionPlugins = vi.fn().mockResolvedValue({ plugins: [listed] })
    const setSessionPluginActivation = vi.fn()
    const client = { sessions: { listSessionPlugins, setSessionPluginActivation } } as unknown as BladeClient

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    expect(await screen.findByText("客户系统")).toBeTruthy()
    expect(screen.queryByText("demo")).toBeNull()
    expect(screen.getByTitle("客户系统")).toBeTruthy()
    fireEvent.click(screen.getByRole("checkbox", { name: "demo 会话激活" }))
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true))
  })

  it("没有显示名时回退技术 ID", async () => {
    const listSessionPlugins = vi.fn().mockResolvedValue({ plugins: [plugin] })
    const client = { sessions: { listSessionPlugins } } as unknown as BladeClient
    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    expect(await screen.findByText("demo")).toBeTruthy()
  })

  it("只在展开时查询，并在 BH 刷新失败后保留已提交的选择和重试入口", async () => {
    const listSessionPlugins = vi.fn().mockResolvedValueOnce({ plugins: [plugin] }).mockRejectedValue(new Error("BH offline"))
    const setSessionPluginActivation = vi.fn().mockResolvedValue({ plugin: { name: "demo", active: true, status: "error", reason: "插件暂不可用" } })
    const client = { sessions: { listSessionPlugins, setSessionPluginActivation } } as unknown as BladeClient
    render(<SessionPluginSelector client={client} sessionId="s1" />)
    expect(listSessionPlugins).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const checkbox = await screen.findByRole("checkbox", { name: "demo 会话激活" })
    fireEvent.click(checkbox)
    await screen.findByText("插件列表暂不可用，点击重试")
    expect((checkbox as HTMLInputElement).checked).toBe(true)
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy()
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true)
  })

  it("切换会话后不采用旧列表的晚到结果", async () => {
    let finish: (result: { plugins: SessionPlugin[] }) => void = () => {}
    const first = new Promise<{ plugins: SessionPlugin[] }>((resolve) => { finish = resolve })
    const listSessionPlugins = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ plugins: [plugin] })
    const client = { sessions: { listSessionPlugins } } as unknown as BladeClient
    const { rerender } = render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    rerender(<SessionPluginSelector client={client} sessionId="s2" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    await screen.findByRole("checkbox", { name: "demo 会话激活" })
    await act(async () => { finish({ plugins: [{ ...plugin, active: true }] }); await first })
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false))
  })

  it("准备中的激活仍可取消，且旧响应不会覆盖取消", async () => {
    let resolveActivate: (value: { plugin: SessionPlugin }) => void = () => {}
    let resolveDeactivate: (value: { plugin: SessionPlugin }) => void = () => {}
    const activating = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveActivate = resolve })
    const deactivating = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveDeactivate = resolve })
    const setSessionPluginActivation = vi.fn().mockReturnValueOnce(activating).mockReturnValueOnce(deactivating)
    const client = {
      sessions: {
        listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
        setSessionPluginActivation,
      },
    } as unknown as BladeClient

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const checkbox = await screen.findByRole("checkbox", { name: "demo 会话激活" })
    fireEvent.click(checkbox)
    expect((checkbox as HTMLInputElement).checked).toBe(true)
    expect((checkbox as HTMLInputElement).disabled).toBe(false)
    fireEvent.click(checkbox)

    await act(async () => { resolveDeactivate({ plugin: { ...plugin, active: false } }); await deactivating })
    await act(async () => { resolveActivate({ plugin: { ...plugin, active: true } }); await activating })
    expect((checkbox as HTMLInputElement).checked).toBe(false)
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(1, "s1", "demo", true)
    expect(setSessionPluginActivation).toHaveBeenNthCalledWith(2, "s1", "demo", false)
  })

  it("旧激活在取消之后才落库时，会重新提交最新选择", async () => {
    let resolveActivate: (value: { plugin: SessionPlugin }) => void = () => {}
    let resolveDeactivate: (value: { plugin: SessionPlugin }) => void = () => {}
    let resolveReconcile: (value: { plugin: SessionPlugin }) => void = () => {}
    const activating = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveActivate = resolve })
    const deactivating = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveDeactivate = resolve })
    const reconciling = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveReconcile = resolve })
    const setSessionPluginActivation = vi.fn()
      .mockReturnValueOnce(activating)
      .mockReturnValueOnce(deactivating)
      .mockReturnValueOnce(reconciling)
    const client = {
      sessions: {
        listSessionPlugins: vi.fn().mockResolvedValue({ plugins: [plugin] }),
        setSessionPluginActivation,
      },
    } as unknown as BladeClient

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const checkbox = await screen.findByRole("checkbox", { name: "demo 会话激活" })
    fireEvent.click(checkbox)
    fireEvent.click(checkbox)

    // The deactivate response can arrive first even though the earlier
    // activation is still pending in the server's write queue.
    await act(async () => { resolveDeactivate({ plugin: { ...plugin, active: false } }); await deactivating })
    await act(async () => { resolveActivate({ plugin: { ...plugin, active: true } }); await activating })
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(3))
    expect(setSessionPluginActivation).toHaveBeenLastCalledWith("s1", "demo", false)
    await act(async () => { resolveReconcile({ plugin: { ...plugin, active: false } }); await reconciling })
    expect((checkbox as HTMLInputElement).checked).toBe(false)
  })

  it("另一插件切换不会让准备完成的激活响应失效", async () => {
    let resolveActivate: (value: { plugin: SessionPlugin }) => void = () => {}
    const activating = new Promise<{ plugin: SessionPlugin }>((resolve) => { resolveActivate = resolve })
    const setSessionPluginActivation = vi.fn()
      .mockReturnValueOnce(activating)
      .mockResolvedValueOnce({ plugin: { name: "other", installed: true, active: false, projected: false, status: "not_prepared" } })
    const onChange = vi.fn()
    const listSessionPlugins = vi.fn().mockResolvedValue({
      plugins: [plugin, { name: "other", installed: true, active: true, projected: false, status: "valid" }],
    })
    const client = {
      sessions: {
        listSessionPlugins,
        setSessionPluginActivation,
      },
    } as unknown as BladeClient

    render(<SessionPluginSelector client={client} sessionId="s1" onChange={onChange} />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const demo = await screen.findByRole("checkbox", { name: "demo 会话激活" })
    fireEvent.click(demo)
    fireEvent.click(screen.getByRole("checkbox", { name: "other 会话激活" }))
    await waitFor(() => expect(setSessionPluginActivation).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(listSessionPlugins).toHaveBeenCalledTimes(2))
    expect((demo as HTMLInputElement).checked).toBe(true)
    expect((demo as HTMLInputElement).disabled).toBe(false)

    await act(async () => {
      resolveActivate({ plugin: { ...plugin, active: true, status: "valid" } })
      await activating
    })
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ ...plugin, active: true, status: "valid" }))
  })

  it("选择请求失败后重新读取服务端选择", async () => {
    const listSessionPlugins = vi.fn()
      .mockResolvedValueOnce({ plugins: [plugin] })
      .mockResolvedValueOnce({ plugins: [plugin] })
    const client = {
      sessions: {
        listSessionPlugins,
        setSessionPluginActivation: vi.fn().mockRejectedValue(new Error("network")),
      },
    } as unknown as BladeClient

    render(<SessionPluginSelector client={client} sessionId="s1" />)
    fireEvent.click(screen.getByRole("button", { name: "会话插件" }))
    const checkbox = await screen.findByRole("checkbox", { name: "demo 会话激活" })
    fireEvent.click(checkbox)

    await screen.findByText("操作未完成，请重试")
    await waitFor(() => expect(listSessionPlugins).toHaveBeenCalledTimes(2))
    expect((checkbox as HTMLInputElement).checked).toBe(false)
  })
})
