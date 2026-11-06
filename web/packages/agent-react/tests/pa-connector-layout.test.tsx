import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { ConnectorDetailLayout } from "../../../../apps/personal-agent/web/ConnectorDetailLayout"

it.each(["connector.builtin.feishu", "connector.builtin.github", "connector.personal.crm"])("PA %s 详情保留账号与连接操作，去掉重复的信息表", name => {
  render(<ConnectorDetailLayout connector={{ name, display_name: "工作应用", description: "连接应用", available: true, source: "builtin", operations: 9, connection: { status: "connected", account_label: "当前账号", verified_at: "" } }}><button type="button">连接操作</button></ConnectorDetailLayout>)
  expect(screen.getByText("当前账号")).toBeTruthy()
  expect(screen.getByRole("button", { name: "连接操作" })).toBeTruthy()
  expect(screen.queryByText("连接信息")).toBeNull()
  expect(screen.queryByText("提供的操作")).toBeNull()
})

it("更换账号须先确认，取消不启动账号连接", async () => {
  const { ConfigConnection } = await import("../src/components/ConfigConnection")
  const edit = vi.fn()
  render(<ConfigConnection detail={{ title: "GitHub" }} status="connected" onEdit={edit} onDisconnect={async () => {}} />)
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "更换账号" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(edit).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }))
  expect(edit).not.toHaveBeenCalled()
  fireEvent.keyDown(screen.getByRole("button", { name: "更多操作" }), { key: "ArrowDown" })
  fireEvent.click(await screen.findByRole("menuitem", { name: "更换账号" }))
  const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "更换账号" })
  await act(async () => { fireEvent.click(confirm) })
  expect(edit).toHaveBeenCalledOnce()
})
