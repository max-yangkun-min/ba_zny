import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ConnectorAuthorization } from "@blade-hq/agent-client"
import { ConnectorConnection } from "../src/components/ConnectorConnection"
import { managedAuthorizationURL } from "../src/components/ManagedConnection"

const view = (extra: Partial<ConnectorAuthorization> = {}): ConnectorAuthorization => ({ provider: "qq-mail", phase: "authorization_required", connection_id: "mail-1", enabled: false, connected: false, user_authorized: false, delivery_bound: false, authorization_url: "https://sw.example/connections/mail-1/authorize", ...extra })
describe("托管邮箱连接", () => {
  it("只接受服务端当前连接的正常页面链接", () => {
    expect(managedAuthorizationURL(view())).toBe("https://sw.example/connections/mail-1/authorize")
    for (const url of ["javascript:alert(1)", "data:text/html,test", "https://u:p@sw.example/connections/mail-1/authorize", "https://sw.example/connections/other/authorize", "https://sw.example/connections/mail-1/authorize?token=secret", "https://sw.example/connections/mail-1/authorize#secret", "https://sw.example/mcp/mail"]) expect(managedAuthorizationURL(view({ authorization_url: url }))).toBeNull()
    expect(managedAuthorizationURL(view({connection_id: undefined}))).toBeNull()
  })
  it("共享入口打开连接页，返回核验时固定连接，暂停不自动恢复", async () => {
    const perform = vi.fn(async () => view({ connected: true, enabled: true, subscription_state: "paused" }))
    const changed = vi.fn(async () => {})
    render(<ConnectorConnection type="managed" read={async () => view()} act={perform} onChanged={changed} bindDelivery />)
    expect((await screen.findByRole("link", { name: "前往连接邮箱" })).getAttribute("rel")).toBe("noopener noreferrer")
    await waitFor(() => expect((screen.getByRole("button", {name: "返回后核验"}) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole("button", {name: "返回后核验"}))
    await screen.findByText("向助手推送已暂停")
    expect(perform).toHaveBeenCalledExactlyOnceWith("finish", {expected_connection_id: "mail-1", enable: true})
    expect(screen.queryByRole("button", {name: "接入助手消息"})).toBeNull()
    expect(changed).toHaveBeenCalledOnce()
  })
  it("卸载后不继续核验或更新宿主", async () => {
    let finish!: (value: ConnectorAuthorization) => void
    const changed = vi.fn(async () => {})
    const perform = vi.fn(() => new Promise<ConnectorAuthorization>(resolve => { finish = resolve }))
    const component = render(<ConnectorConnection type="managed" read={async () => view()} act={perform} onChanged={changed} />)
    await waitFor(() => expect((screen.getByRole("button", {name: "返回后核验"}) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole("button", {name: "返回后核验"}))
    component.unmount()
    await act(async () => { finish(view({connected:true})); await Promise.resolve() })
    expect(changed).not.toHaveBeenCalled()
  })
})
