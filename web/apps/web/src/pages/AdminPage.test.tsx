import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const routeState = vi.hoisted(() => ({ isAdmin: true, search: "" }))

vi.mock("@/agent", () => ({
  useAuthStore: (selector: (state: { user: { is_admin: boolean } }) => unknown) =>
    selector({ user: { is_admin: routeState.isAdmin } }),
}))
vi.mock("@/agent/api/client", () => ({ apiFetch: vi.fn() }))
vi.mock("@/components/settings/AsrCard", () => ({ AsrCard: () => <p>语音识别配置</p> }))
vi.mock("@/components/settings/EnvBucketsPanel", () => ({
  PlatformEnvPanel: () => <p>平台环境变量配置</p>,
}))
vi.mock("@/components/settings/ModelConfigPanel", () => ({
  ModelConfigPanel: () => <p>模型服务配置</p>,
}))
vi.mock("@/components/settings/RuntimePanel", () => ({
  SandboxLimitsPanel: () => <p>沙盒资源限制配置</p>,
}))
vi.mock("@/components/settings/SentryCard", () => ({ SentryCard: () => <p>Sentry DSN 配置</p> }))
vi.mock("@/components/settings/SiteVisitsCard", () => ({
  SiteVisitsCard: () => <p>访问统计展示配置</p>,
}))
vi.mock("@/components/settings/WebAccessCard", () => ({ WebAccessCard: () => <p>联网检索配置</p> }))
vi.mock("@/components/settings/NavConfigPanel", () => ({
  NavConfigPanel: () => <p>导航页签配置</p>,
}))
vi.mock("./AdminOverviewPage", () => ({
  AdminOverviewPage: () => <p>管理员总览内容</p>,
}))
vi.mock("./SessionsConsolePage", () => ({ SessionsConsolePage: () => <p>运行会话</p> }))
vi.mock("wouter", () => ({
  Redirect: ({ to }: { to: string }) => <p>redirect:{to}</p>,
  useLocation: () => ["/admin", vi.fn()],
  useSearch: () => routeState.search,
}))

import { AdminPage } from "./AdminPage"

function renderPage() {
  return renderToStaticMarkup(<AdminPage />)
}

beforeEach(() => {
  routeState.isAdmin = true
  routeState.search = ""
})

describe("运营中心页面", () => {
  it("普通用户只能访问自己的运行会话", () => {
    routeState.isAdmin = false

    const html = renderPage()

    expect(html).toContain("运行会话")
    expect(html).not.toContain("模型服务配置")
    expect(html).not.toContain("Sentry DSN 配置")
  })

  it("由管理员页面独占渲染平台配置", () => {
    routeState.search = "tab=capabilities"
    const capabilities = renderPage()
    expect(capabilities).toContain("联网检索配置")
    expect(capabilities).toContain("语音识别配置")
    expect(capabilities).toContain("Sentry DSN 配置")
    expect(capabilities).toContain("访问统计展示配置")

    routeState.search = "tab=env"
    expect(renderPage()).toContain("平台环境变量配置")

    routeState.search = "tab=runtime"
    expect(renderPage()).toContain("沙盒资源限制配置")

    routeState.search = "tab=nav"
    expect(renderPage()).toContain("导航页签配置")
  })

  it("普通用户看不到导航配置", () => {
    routeState.isAdmin = false
    routeState.search = "tab=nav"

    expect(renderPage()).not.toContain("导航页签配置")
  })

  it("默认展示管理员总览和权限标识", () => {
    const html = renderPage()

    expect(html).toContain("运营中心")
    expect(html).toContain("仅管理员")
    expect(html).toContain("管理员总览内容")
  })

  it("左上角提供返回首页入口，普通用户也在", () => {
    expect(renderPage()).toContain("返回首页")

    routeState.isAdmin = false

    expect(renderPage()).toContain("返回首页")
  })

  it("不复制普通设置中的个人观测和诊断入口", () => {
    const html = renderPage()

    expect(html).not.toContain("LLM 观测")
    expect(html).not.toContain("系统信息")
    expect(html).toContain("运行会话")
  })

  it("旧的配置链接继续进入原页面", () => {
    routeState.search = "tab=models"

    expect(renderPage()).toContain("模型服务配置")
  })

})
