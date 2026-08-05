import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  canDeleteFactoryProject,
  FactorySidebarProjectsLoading,
  isFactoryProjectQuery,
  shouldShowFactoryDrafts,
} from "./FactoryWorkspaceSidebar"

describe("canDeleteFactoryProject", () => {
  it("只允许项目创建者使用删除入口", () => {
    expect(canDeleteFactoryProject("owner-1", "owner-1")).toBe(true)
    expect(canDeleteFactoryProject("owner-1", "member-1")).toBe(false)
  })

  it("身份字段缺失时默认隐藏删除入口", () => {
    expect(canDeleteFactoryProject(undefined, "owner-1")).toBe(false)
    expect(canDeleteFactoryProject("owner-1", undefined)).toBe(false)
  })
})

describe("isFactoryProjectQuery", () => {
  it("识别数字或字符串项目 ID 的项目级缓存", () => {
    expect(isFactoryProjectQuery(["agent-board", "project", "42"], 42)).toBe(true)
    expect(isFactoryProjectQuery(["agent-board", "sessions", 42], 42)).toBe(true)
    expect(isFactoryProjectQuery(["agent-board", "project-history", 42, "sidebar"], 42)).toBe(
      true,
    )
  })

  it("保留项目列表和其他项目缓存", () => {
    expect(isFactoryProjectQuery(["agent-board", "projects"], 42)).toBe(false)
    expect(isFactoryProjectQuery(["agent-board", "sessions", 41], 42)).toBe(false)
    expect(isFactoryProjectQuery(["sessions", "home-sidebar", 42], 42)).toBe(false)
  })
})

describe("shouldShowFactoryDrafts", () => {
  it("草稿数量为 0 时隐藏草稿条目", () => {
    expect(shouldShowFactoryDrafts(false, 0)).toBe(false)
  })

  it("展开侧边栏且存在草稿时显示草稿条目", () => {
    expect(shouldShowFactoryDrafts(false, 1)).toBe(true)
    expect(shouldShowFactoryDrafts(true, 1)).toBe(false)
  })
})

describe("FactorySidebarProjectsLoading", () => {
  it("项目请求未完成时保留侧栏行高并暴露加载状态", () => {
    const html = renderToStaticMarkup(createElement(FactorySidebarProjectsLoading, { count: 3 }))

    expect(html).toContain('aria-label="正在加载项目"')
    expect(html).toContain("animate-pulse")
    expect(html.match(/aria-hidden="true"/g)).toHaveLength(3)
  })
})
