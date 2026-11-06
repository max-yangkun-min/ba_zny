import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { ManagedConnection } from "../src/components/ManagedConnection"

it("邮箱诊断显示邮箱同步记录，不读取飞书通道字段；未连接时不请求诊断", async () => {
  const connection = { provider: "netease-mail" as const, phase: "connected" as const, connected: true, enabled: true, user_authorized: true, delivery_bound: true, connection_id: "mail-1" }
  const diagnostics = vi.fn(async () => ({ connection, audit_events: [], runtime: { last_sync_at_ms: 1793948343901, next_retry_at_ms: 0, consecutive_failures: 0, deliveries: [], source_counts: [], uid: 1, uidvalidity: 1 } }))
  const first = render(<ManagedConnection read={async () => connection} act={vi.fn()} onChanged={vi.fn()} diagnostics={diagnostics} detail={{ title: "网易邮箱" }} />)
  await screen.findByText("已连接")
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "遇到问题？" }))
  expect(await screen.findByText(/最近同步时间：/)).toBeTruthy()
  expect(screen.queryByText(/接收通道记录/)).toBeNull()
  first.unmount()
  diagnostics.mockClear()
  render(<ManagedConnection read={async () => ({ ...connection, connected: false, connection_id: undefined })} act={vi.fn()} onChanged={vi.fn()} diagnostics={diagnostics} detail={{ title: "网易邮箱" }} />)
  await screen.findByLabelText("邮箱地址")
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "遇到问题？" }))
  expect(await screen.findByText("账号：尚未连接")).toBeTruthy()
  expect(diagnostics).not.toHaveBeenCalled()
})
