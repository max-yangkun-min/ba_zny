import { BladeClient } from "@blade-hq/agent-client"
import { fireEvent, render, screen } from "@testing-library/react"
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
  expect(screen.getByRole("link", { name: "外部页面" }).getAttribute("target")).toBe("_blank")
  fireEvent.click(screen.getByRole("button", { name: "登录客户系统" }))
  expect(screen.getByRole("dialog")).toBeTruthy()
  const url=new URL((screen.getByTitle("业务账号登录页面") as HTMLIFrameElement).src)
  expect(url.origin+url.pathname).toBe("https://blade.example/connector-auth/connector.personal.crm")
  expect(url.searchParams.get("embedded")).toBe("1")
  expect(url.searchParams.get("handoff")).toBeTruthy()
  expect(url.searchParams.get("session_id")).toBeNull()
  expect(url.toString()).not.toContain("token=")
  fireEvent.click(screen.getByRole("button", { name: "返回连接器" }))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("直接从聊天授权链接进入时显示登录卡，连接前不展示规则", async () => {
  const client = new BladeClient({baseUrl:"https://blade.example",token:"test"})
  const read=vi.spyOn(client.connectors,"rules").mockResolvedValue({groups:[]})
  render(<BladeProvider client={client}><ExternalAnchor href="/connector-auth/connector.personal.crm">登录客户系统</ExternalAnchor></BladeProvider>)
  fireEvent.click(screen.getByRole("button",{name:"登录客户系统"}))
  expect(await screen.findByTitle("业务账号登录页面")).toBeTruthy()
  expect(screen.queryByRole("radio")).toBeNull()
  expect(read).not.toHaveBeenCalled()
})
