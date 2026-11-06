import { BladeClient } from "@blade-hq/agent-client"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeAll, expect, it, vi } from "vitest"
import { BladeProvider } from "../src/context"
import { ExternalAnchor } from "../src/chat/markdown/ExternalAnchor"

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", "") }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open") }
})
it("聊天里的 BA 登录入口显示按钮并打开浮层，外部同名地址仍是普通链接", () => {
  const client = new BladeClient({ baseUrl: "https://blade.example", token: "test" })
  vi.spyOn(client.connectors, "rules").mockResolvedValue({groups:[]})
  render(<BladeProvider client={client}>
    <ExternalAnchor href="/connector-auth/connector.personal.crm?session_id=chat">登录客户系统</ExternalAnchor>
    <ExternalAnchor href="https://other.example/connector-auth/connector.personal.crm">外部页面</ExternalAnchor>
  </BladeProvider>)
  fireEvent.click(screen.getByRole("button", { name: "登录客户系统" }))
  expect(screen.getByRole("dialog")).toBeTruthy()
  const url=new URL((screen.getByTitle("业务账号登录页面") as HTMLIFrameElement).src)
  expect(url.origin+url.pathname).toBe("https://blade.example/connector-auth/connector.personal.crm")
  expect(url.searchParams.get("embedded")).toBe("1")
  expect(url.searchParams.get("handoff")).toBeTruthy()
  expect(url.searchParams.get("session_id")).toBeNull()
  expect(url.toString()).not.toContain("token=")
  expect(screen.getByRole("link", { name: "外部页面" }).getAttribute("target")).toBe("_blank")
  fireEvent.click(screen.getByRole("button", { name: "返回连接器" }))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("直接从聊天授权链接进入浏览器弹窗也可设置使用规则",async()=>{
  const client = new BladeClient({baseUrl:"https://blade.example",token:"test"})
  const group={id:"read",label:"查看消息",description:"阅读",default:"allow" as const,current:"allow" as const,tools:["read"],tool_details:[{name:"read",label:"阅读"}]}
  const read=vi.spyOn(client.connectors,"rules").mockResolvedValue({groups:[group]})
  const update=vi.spyOn(client.connectors,"updateRules").mockResolvedValue({groups:[{...group,current:"off"}]})
  render(<BladeProvider client={client}><ExternalAnchor href="/connector-auth/connector.personal.crm">登录客户系统</ExternalAnchor></BladeProvider>)
  fireEvent.click(screen.getByRole("button",{name:"登录客户系统"}))
  fireEvent.click(await screen.findByRole("radio",{name:"查看消息：关"}))
  expect(read).toHaveBeenCalledWith("connector.personal.crm")
  await waitFor(() => expect(screen.getByRole("radio",{name:"查看消息：关"}).getAttribute("aria-checked")).toBe("true"))
  expect(update).toHaveBeenCalledWith("connector.personal.crm",{read:"off"})
})
