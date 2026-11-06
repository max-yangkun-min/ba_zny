import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ConnectorRules } from "@blade-hq/agent-client"
import { ConnectorRulesPanel } from "../src/components/ConnectorRulesPanel"

const initial: ConnectorRules = {groups:[
 {id:"send",label:"发送消息",description:"对外发送",default:"ask",current:"ask",tools:["message_send"],tool_details:[{name:"message_send",label:"发送消息"}],category:"im",category_name:"消息",authorization:"required"},
 {id:"read",label:"查看日程",description:"阅读日历",default:"allow",current:"off",tools:["calendar_get"],tool_details:[{name:"calendar_get",label:"查看日程"}],category:"calendar",category_name:"日历",authorization:"authorized"},
]}
describe("connector usage rules",() => {
 it("keeps the last confirmed value on failure and then accepts a retry",async () => {
  const update=vi.fn().mockRejectedValueOnce(new Error("failure")).mockResolvedValue({groups:initial.groups.map(group => group.id==="send" ? {...group,current:"off"} : group)})
  render(<ConnectorRulesPanel read={async () => initial} update={update} />)
  fireEvent.click(await screen.findByRole("radio",{name:"发送消息：关"}))
  expect((await screen.findByRole("alert")).textContent).toContain("已保留之前的设置")
  expect(screen.getByRole("radio",{name:"发送消息：问我"}).getAttribute("aria-checked")).toBe("true")
  fireEvent.click(screen.getByRole("radio",{name:"发送消息：关"}))
  await waitFor(() => expect(screen.getByRole("radio",{name:"发送消息：关"}).getAttribute("aria-checked")).toBe("true"))
  expect(update).toHaveBeenLastCalledWith({send:"off"})
 })
 it("filters by business category and resets the entire connector to defaults",async () => {
  const update=vi.fn().mockResolvedValue(initial)
  render(<ConnectorRulesPanel read={async () => initial} update={update} />)
  await screen.findByText("未授权 · 用到时扫码")
  fireEvent.click(screen.getByRole("button",{name:"日历"}))
  expect(screen.queryByRole("radio",{name:"发送消息：关"})).toBeNull()
  expect(screen.getByRole("radio",{name:"查看日程：关"})).toBeTruthy()
  fireEvent.click(screen.getByRole("button",{name:"恢复默认"}))
  await waitFor(() => expect(update).toHaveBeenCalledWith({send:"ask",read:"allow"}))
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
  await screen.findByRole("radio",{name:"发送消息：关"})
  if (duringSave) fireEvent.click(screen.getByRole("radio",{name:"发送消息：关"}))
  rerender(<ConnectorRulesPanel {...props} refresh={1} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  if (!duringSave) fireEvent.click(screen.getByRole("radio",{name:"发送消息：关"}))
  await act(async () => finishSave(saved))
  expect(screen.getByRole("radio",{name:"发送消息：关"}).getAttribute("aria-checked")).toBe("true")
  const calls=count.mock.calls.length
  await act(async () => finishRead(initial))
  expect(screen.getByRole("radio",{name:"发送消息：关"}).getAttribute("aria-checked")).toBe("true")
  expect(count).toHaveBeenCalledTimes(calls)
 })

})
