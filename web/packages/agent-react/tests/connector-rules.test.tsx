import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ConnectorRules } from "@blade-hq/agent-client"
import { ConnectorRulesPanel } from "../src/components/ConnectorRulesPanel"

const initial: ConnectorRules = {groups:[
 {id:"send",label:"发送消息",description:"对外发送",default:"allow",current:"allow",tools:["message_send"],tool_details:[{name:"message_send",label:"发送消息"}],category:"im",category_name:"消息",authorization:"required"},
 {id:"read",label:"查看日程",description:"阅读日历",default:"allow",current:"off",tools:["calendar_get"],tool_details:[{name:"calendar_get",label:"查看日程"}],category:"calendar",category_name:"日历",authorization:"authorized"},
]}
describe("connector usage rules",() => {
 it("keeps the last confirmed value on failure and then accepts a retry",async () => {
  const update=vi.fn().mockRejectedValueOnce(new Error("failure")).mockResolvedValue({groups:initial.groups.map(group => group.id==="send" ? {...group,current:"off"} : group)})
  render(<ConnectorRulesPanel read={async () => initial} update={update} />)
  fireEvent.click(await screen.findByRole("switch",{name:"发送消息：启用"}))
  expect((await screen.findByRole("alert")).textContent).toContain("已保留之前的设置")
  expect(screen.getByRole("switch",{name:"发送消息：启用"}).getAttribute("aria-checked")).toBe("true")
  fireEvent.click(screen.getByRole("switch",{name:"发送消息：启用"}))
  await waitFor(() => expect(screen.getByRole("switch",{name:"发送消息：关闭"}).getAttribute("aria-checked")).toBe("false"))
  expect(update).toHaveBeenLastCalledWith({send:"off"})
 })
 it("filters by business category and resets the entire connector to defaults",async () => {
  const update=vi.fn().mockResolvedValue(initial)
  render(<ConnectorRulesPanel read={async () => initial} update={update} />)
  await screen.findByText("用到时授权")
  fireEvent.click(screen.getByRole("button",{name:"日历"}))
  expect(screen.queryByRole("switch",{name:"发送消息：启用"})).toBeNull()
  expect(screen.getByRole("switch",{name:"查看日程：关闭"})).toBeTruthy()
  fireEvent.click(screen.getByRole("button",{name:"恢复默认"}))
  await waitFor(() => expect(update).toHaveBeenCalledWith({send:"allow",read:"allow"}))
 })
 it("loads no stale data after unmount",async () => {
  let finish!: (view: ConnectorRules) => void
  const read=vi.fn(() => new Promise<ConnectorRules>(resolve => {finish=resolve}))
  const count=vi.fn()
  const {unmount}=render(<ConnectorRulesPanel read={read} update={vi.fn()} onCountChange={count} />)
  await waitFor(() => expect(read).toHaveBeenCalledOnce())
  unmount();finish(initial)
  await Promise.resolve()
  expect(count).not.toHaveBeenCalled()
 })
 it.each([false,true])("ignores an old read that resolves after a save (refresh during save: %s)",async (duringSave) => {
  let finishRead!: (value: ConnectorRules) => void
  let finishSave!: (value: ConnectorRules) => void
  const saved: ConnectorRules={groups:initial.groups.map(group => group.id === "send" ? {...group,current:"off"} : group)}
  const read=vi.fn().mockResolvedValueOnce(initial).mockImplementation(() => new Promise<ConnectorRules>(resolve => {finishRead=resolve}))
  const update=vi.fn(() => new Promise<ConnectorRules>(resolve => {finishSave=resolve}))
  const count=vi.fn()
  const props={read,update,onCountChange:count}
  const {rerender}=render(<ConnectorRulesPanel {...props} />)
  await screen.findByRole("switch",{name:"发送消息：启用"})
  if (duringSave) fireEvent.click(screen.getByRole("switch",{name:"发送消息：启用"}))
  rerender(<ConnectorRulesPanel {...props} refresh={1} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  if (!duringSave) fireEvent.click(screen.getByRole("switch",{name:"发送消息：启用"}))
  await act(async () => finishSave(saved))
  expect(screen.getByRole("switch",{name:"发送消息：关闭"}).getAttribute("aria-checked")).toBe("false")
  const calls=count.mock.calls.length
  await act(async () => finishRead(initial))
  expect(screen.getByRole("switch",{name:"发送消息：关闭"}).getAttribute("aria-checked")).toBe("false")
  expect(count).toHaveBeenCalledTimes(calls)
 })

})

it("详情默认显示第一个业务分类，并允许查看全部分类", async () => {
  render(<ConnectorRulesPanel compact read={async () => initial} update={vi.fn()} />)
  await screen.findByRole("switch", { name: "发送消息：启用" })
  expect(screen.queryByRole("switch", { name: "查看日程：关闭" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "全部" }))
  expect(screen.getByRole("switch", { name: "查看日程：关闭" })).toBeTruthy()
})

it("真实目录中的四个业务分类可切换，表情回应归入同名消息分类", async () => {
  const fixture = await import("../../../../apps/personal-agent/tests/fixtures/feishu-rules.fixture.json")
  const rules = { groups: fixture.groups } as ConnectorRules
  render(<ConnectorRulesPanel compact read={async () => rules} update={vi.fn()} />)
  await screen.findByRole("button", { name: "消息与群组" })
  expect(screen.getAllByRole("button", { name: "消息与群组" })).toHaveLength(1)
  for (const [category, label] of [["消息与群组", "表情回应"], ["日历", "查看"], ["文档与演示", "查看"], ["任务", "查看"]]) {
    fireEvent.click(screen.getByRole("button", { name: category }))
    expect(screen.getByRole("switch", { name: `${label}：启用` })).toBeTruthy()
    if (category !== "消息与群组") expect(screen.queryByRole("switch", { name: "表情回应：启用" })).toBeNull()
  }
})

it("飞书按效果展示说明，全部分类补充分类名，保存仍使用原规则ID", async () => {
  const fixture = await import("../../../../apps/personal-agent/tests/fixtures/feishu-rules.fixture.json")
  const rules = { groups: fixture.groups } as ConnectorRules
  const update = vi.fn(async () => rules)
  render(<ConnectorRulesPanel compact read={async () => rules} update={update} />)
  await screen.findByRole("switch", { name: "查看：启用" })
  expect(screen.queryByText("日历查看")).toBeNull()
  expect(screen.queryByText("使用此类飞书操作")).toBeNull()
  expect(screen.getByText("只读取，不改动任何内容")).toBeTruthy()
  expect(screen.getByText("新建或修改内容")).toBeTruthy()
  expect(screen.getByText("删除后可能无法恢复")).toBeTruthy()
  fireEvent.click(screen.getByRole("switch", { name: "创建和修改：启用" }))
  await waitFor(() => expect(update).toHaveBeenCalledWith({ "feishu:calendar:write": "off" }))
  fireEvent.click(screen.getByRole("button", { name: "消息与群组" }))
  expect(screen.getByText("以机器人身份对外发送，发出后无法撤回")).toBeTruthy()
  expect(screen.getByText("给消息加或撤回表情")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "全部" }))
  expect(screen.getByRole("switch", { name: "日历 · 查看：启用" })).toBeTruthy()
  expect(screen.getByRole("switch", { name: "任务 · 创建和修改：启用" })).toBeTruthy()
})
