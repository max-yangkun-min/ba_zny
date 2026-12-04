import { Writable } from "node:stream"
import { renderToPipeableStream } from "react-dom/server"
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
  SandboxLimitsPanel: () => <p>会话并发设置</p>,
}))
vi.mock("@/components/settings/SentryCard", () => ({ SentryCard: () => <p>Sentry DSN 配置</p> }))
vi.mock("@/components/settings/WebAccessCard", () => ({ WebAccessCard: () => <p>联网检索配置</p> }))
vi.mock("@/components/settings/SiteNoticePanel", () => ({
  SiteNoticePanel: () => <p>通知内容配置</p>,
}))
vi.mock("./AdminOverviewPage", () => ({
  AdminOverviewPage: () => <p>管理员总览内容</p>,
}))
const storageModuleLoaded = vi.hoisted(() => vi.fn())
vi.mock("@/components/admin/StorageGovernancePanel", () => {
  storageModuleLoaded()
  return { StorageGovernancePanel: () => <p>会话存储扫描内容</p> }
})
const onboardingModuleLoaded = vi.hoisted(() => vi.fn())
vi.mock("@/components/admin/OnboardingPanel", () => {
  onboardingModuleLoaded()
  return { OnboardingPanel: () => <p>欢迎问卷编辑面板</p> }
})
vi.mock("./SessionsConsolePage", () => ({ SessionsConsolePage: () => <p>运行会话内容</p> }))
vi.mock("wouter", () => ({
  Redirect: ({ to }: { to: string }) => <p>redirect:{to}</p>,
  useLocation: () => ["/admin", vi.fn()],
  useSearch: () => routeState.search,
}))

import { AdminPage } from "./AdminPage"

async function renderPage(): Promise<string> {
  const chunks: string[] = []
  const sink = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk))
      done()
    },
  })
  renderToPipeableStream(<AdminPage />).pipe(sink)
  await new Promise<void>((resolve, reject) => {
    sink.on("finish", resolve)
    sink.on("error", reject)
  })
  return chunks.join("")
}

beforeEach(() => {
  routeState.isAdmin = true
  routeState.search = ""
})

describe("运营中心页面", () => {
  it("普通用户只能访问自己的运行会话", async () => {
    routeState.isAdmin = false

    const html = await renderPage()

    expect(html).toContain("会话控制台")
    expect(html).not.toContain("模型服务配置")
    expect(html).not.toContain("Sentry DSN 配置")
  })

  it("仅管理员打开欢迎问卷时才加载编辑面板", async () => {
    expect(await renderPage()).toContain("欢迎问卷")
    expect(onboardingModuleLoaded).not.toHaveBeenCalled()

    routeState.search = "tab=onboarding"
    routeState.isAdmin = false
    expect(await renderPage()).not.toContain("欢迎问卷")
    expect(onboardingModuleLoaded).not.toHaveBeenCalled()

    routeState.isAdmin = true
    expect(await renderPage()).toContain("欢迎问卷编辑面板")
    expect(onboardingModuleLoaded).toHaveBeenCalledTimes(1)
  })

  it("仅管理员打开存储治理时才加载面板", async () => {
    expect(await renderPage()).toContain("存储治理")
    expect(storageModuleLoaded).not.toHaveBeenCalled()

    routeState.search = "tab=storage"
    routeState.isAdmin = false
    const ordinary = await renderPage()
    expect(ordinary).toContain("运行会话内容")
    expect(ordinary).not.toContain("存储治理")
    expect(storageModuleLoaded).not.toHaveBeenCalled()

    routeState.isAdmin = true
    expect(await renderPage()).toContain("会话存储扫描内容")
    expect(storageModuleLoaded).toHaveBeenCalledTimes(1)
  })

  it("由管理员页面独占渲染平台配置", async () => {
    routeState.search = "tab=capabilities"
    const capabilities = await renderPage()
    expect(capabilities).toContain("联网检索配置")
    expect(capabilities).toContain("语音识别配置")
    expect(capabilities).toContain("Sentry DSN 配置")
    expect(capabilities).not.toContain("访问统计展示配置")

    routeState.search = "tab=env"
    expect(await renderPage()).toContain("平台环境变量配置")

    routeState.search = "tab=runtime"
    expect(await renderPage()).toContain("会话并发设置")

    routeState.search = "tab=nav"
    expect(await renderPage()).not.toContain("导航配置")

    routeState.search = "tab=notice"
    expect(await renderPage()).toContain("通知内容配置")
  })

  it("普通用户看不到导航配置", async () => {
    routeState.isAdmin = false
    routeState.search = "tab=nav"

    expect(await renderPage()).not.toContain("导航页签配置")
    routeState.search = "tab=notice"
    expect(await renderPage()).not.toContain("通知内容配置")
  })

  it("默认展示管理员总览和权限标识", async () => {
    const html = await renderPage()

    expect(html).toContain("运营中心")
    expect(html).toContain("仅管理员")
    expect(html).toContain("管理员总览内容")
  })

  it("左上角提供返回首页入口，普通用户也在", async () => {
    expect(await renderPage()).toContain("返回首页")

    routeState.isAdmin = false

    expect(await renderPage()).toContain("返回首页")
  })

  it("不复制普通设置中的个人观测和诊断入口", async () => {
    const html = await renderPage()

    expect(html).not.toContain("LLM 观测")
    expect(html).not.toContain("系统信息")
    expect(html).toContain("会话控制台")
  })

  it("旧的配置链接继续进入原页面", async () => {
    routeState.search = "tab=models"

    expect(await renderPage()).toContain("模型服务配置")
  })
})
