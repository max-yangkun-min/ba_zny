import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const appearance = vi.hoisted(() => ({ styleTheme: "default" }))
vi.mock("@/agent/theme/use-web-appearance", () => ({ useWebAppearance: () => appearance }))

const authState = vi.hoisted(() => ({
  rechargeAvailable: false,
  user: { display_name: "张三", username: "zhangsan", is_admin: false } as {
    display_name: string
    username: string
    is_admin: boolean
  } | null,
}))

vi.mock("@/agent", () => ({
  resolveEffectiveTheme: (theme: string) => theme,
  useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: authState.user, logout: vi.fn() }),
  useRuntimeFeaturesStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ memoryEnabled: false, rechargeAvailable: authState.rechargeAvailable }),
  useUiStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ theme: "light", effectiveTheme: "light", setTheme: vi.fn() }),
}))
vi.mock("@/agent/routes", () => ({ MEMORIES_ROUTE: "/memories", FEEDBACK_ROUTE: "/feedback" }))
const feedbackState = vi.hoisted(() => ({ unread: 0 }))
// 侧栏只关心"有没有未读"，这里用桩代替真实的网络请求。
vi.mock("./use-feedback-unread", () => ({
  useFeedbackUnread: () => feedbackState.unread,
}))
vi.mock("@/components/settings/settings-dialog-store", () => ({
  useSettingsDialog: () => ({ openSettings: vi.fn() }),
}))
vi.mock("@blade-hq/ui/composites/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock("wouter", () => ({ useLocation: () => ["/chat", vi.fn()] }))

import { SidebarUserFooter } from "./SidebarUserFooter"

function renderFooter() {
  return renderToStaticMarkup(<SidebarUserFooter />)
}

beforeEach(() => {
  authState.rechargeAvailable = false
  appearance.styleTheme = "default"
  authState.user = { display_name: "张三", username: "zhangsan", is_admin: false }
  feedbackState.unread = 0
})

describe("侧栏底部账号区", () => {
  it("展开态不渲染头像和用户名，只留三个点菜单", () => {
    authState.user = { display_name: "张三", username: "zhangsan", is_admin: true }

    const html = renderFooter()

    expect(html).not.toMatch(/>张三</)
    expect(html).not.toMatch(/>管理员</)
    expect(html).not.toContain("rounded-full bg-[hsl(var(--brand))]")
    expect(html).toContain('aria-label="账号详情：张三（管理员）"')
    expect(html).toContain("我的资料")
    expect(html).toContain("设置")
    expect(html).not.toMatch(/>\s*退出登录\s*</)
    expect(html).toContain('aria-label="退出登录"')
    expect(html).not.toContain("text-destructive")
  })

  it("普通账号不显示管理员徽标", () => {
    const html = renderFooter()

    expect(html).not.toMatch(/>张三</)
    expect(html).not.toContain("管理员")
    expect(html).toContain('aria-label="账号详情：张三"')
  })

  it("未登录时不显示管理员徽标", () => {
    authState.user = null

    const html = renderFooter()

    expect(html).not.toMatch(/>未登录</)
    expect(html).not.toContain("管理员")
    expect(html).toContain('aria-label="账号详情：未登录"')
  })

  it("登录后在头像菜单显示我的资料", () => {
    expect(renderFooter()).toContain("我的资料")
    authState.user = null
    expect(renderFooter()).not.toContain("我的资料")
  })

  it("菜单里有意见反馈入口，未读时显示计数", () => {
    expect(renderFooter()).toContain("意见反馈")

    feedbackState.unread = 2

    const html = renderFooter()
    expect(html).toContain("意见反馈")
    expect(html).toContain('aria-label="2 条新回复"')
  })

  it("收起态只留头像，没有名字也没有徽标", () => {
    authState.user = { display_name: "张三", username: "zhangsan", is_admin: true }

    const html = renderToStaticMarkup(<SidebarUserFooter variant="rail" />)

    expect(html).not.toContain("管理员")
    expect(html).toContain('aria-label="用户菜单：张三"')
  })
})

it("hides the mode switch in Win98 and zny and restores it for other appearances", () => {
  appearance.styleTheme = "win98"
  expect(renderFooter()).not.toContain("切换到深色模式")
  appearance.styleTheme = "zny"
  expect(renderFooter()).not.toContain("切换到深色模式")
  expect(renderFooter()).toContain("设置")
  appearance.styleTheme = "military"
  expect(renderFooter()).toContain("切换到深色模式")
})

it("充值开放且已登录时才显示余额充值", () => {
  expect(renderFooter()).not.toContain("余额充值")
  authState.rechargeAvailable = true
  expect(renderFooter()).toContain("余额充值")
  authState.user = null
  expect(renderFooter()).not.toContain("余额充值")
})
