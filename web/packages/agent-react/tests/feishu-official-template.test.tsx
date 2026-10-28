import { act, fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { DeviceConnection } from "../src/components/DeviceConnection"
import type { ConnectorAuthorization } from "@blade-hq/agent-client"

it("shows template permissions without SW capabilities and separates application approval from personal consent", async () => {
  const value: ConnectorAuthorization = {
    phase: "ready", app_id: "app", user_authorized: true, delivery_bound: false,
    permission_template: { id: "official", name: "飞书官方推荐权限", source: "https://open.feishu.cn/lark-cli/apis/scopes.json" },
    capabilities: [], permissions: [
      { scope: "note:note:read", name: "读取笔记", identity: "user", template: true, app_status: "missing", user_status: "not_granted" },
      { scope: "calendar:calendar:read", name: "读取日历", identity: "user", template: true, app_status: "granted", user_status: "not_granted" },
      { scope: "wiki:wiki:readonly", name: "读取知识库", identity: "user", template: true, app_status: "unknown", user_status: "not_granted" },
    ],
  }
  const perform = vi.fn()
  render(<DeviceConnection read={async () => value} act={perform} onChanged={async () => {}} />)
  const summary = await screen.findByText(/飞书官方推荐权限 · 1 项应用未开通 · 1 项待本人授权 · 1 项待核验/)
  await act(async () => { fireEvent.click(summary) })
  expect(screen.getByText("读取笔记")).toBeTruthy()
  expect(screen.getByText("应用未开通，请在飞书确认企业审批或发布要求；本人尚未授权")).toBeTruthy()
  expect(screen.getByText("应用已开通；本人尚未授权")).toBeTruthy()
  expect(screen.getByText("应用开通情况待核验；本人尚未授权")).toBeTruthy()
  expect(perform).not.toHaveBeenCalled()
})
