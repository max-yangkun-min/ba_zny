import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({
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
    selector({ memoryEnabled: false }),
  useUiStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ theme: "light", setTheme: vi.fn() }),
}))
vi.mock("@/agent/routes", () => ({ MEMORIES_ROUTE: "/memories" }))
vi.mock("@/components/settings/settings-dialog-store", () => ({
  useSettingsDialog: () => ({ openSettings: vi.fn() }),
}))
// 账号菜单本身不是这条用例的对象，去掉 Radix 才不用为静态渲染铺 jsdom。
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
  authState.user = { display_name: "张三", username: "zhangsan", is_admin: false }
})

describe("侧栏底部账号区", () => {
  it("管理员账号在名字旁显示管理员徽标", () => {
    authState.user = { display_name: "张三", username: "zhangsan", is_admin: true }

    const html = renderFooter()

    expect(html).toContain("张三")
    // 徽标要挨着名字，不是被推到行尾贴着「⋯」：名字那段 span 关掉之后紧跟着就是徽标。
    expect(html).toMatch(/张三<\/span><span[^>]*>管理员<\/span>/)
    expect(html).toContain('aria-label="账号详情：张三（管理员）"')
  })

  it("普通账号不显示管理员徽标", () => {
    const html = renderFooter()

    expect(html).toContain("张三")
    expect(html).not.toContain("管理员")
    expect(html).toContain('aria-label="账号详情：张三"')
  })

  it("未登录时不显示管理员徽标", () => {
    authState.user = null

    const html = renderFooter()

    expect(html).toContain("未登录")
    expect(html).not.toContain("管理员")
  })

  it("收起态只留头像，没有名字也没有徽标", () => {
    authState.user = { display_name: "张三", username: "zhangsan", is_admin: true }

    const html = renderToStaticMarkup(<SidebarUserFooter variant="rail" />)

    expect(html).not.toContain("管理员")
    expect(html).toContain('aria-label="用户菜单：张三"')
  })
})
