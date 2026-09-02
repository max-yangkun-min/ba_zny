import { describe, expect, it } from "vitest"
import { formatProjectTime, projectSlug, toFactoryProject } from "@/lib/factory-projects"

describe("toFactoryProject", () => {
  it("容错解析：缺字段给默认值，非法 status 归为 pending，无 id 丢弃", () => {
    expect(toFactoryProject({ id: 3, status: "weird" })).toMatchObject({
      id: 3,
      name: "未命名项目",
      status: "pending",
      is_favorite: false,
    })
    expect(toFactoryProject({ name: "没有 id" })).toBeNull()
    expect(toFactoryProject(null)).toBeNull()
  })
})

describe("projectSlug", () => {
  it("取工作区路径末段，空路径回落 project-<id>", () => {
    expect(projectSlug({ id: 1, workspace_path: "/data/ws/happy-bird/" })).toBe("happy-bird")
    expect(projectSlug({ id: 7, workspace_path: "" })).toBe("project-7")
  })
})

describe("formatProjectTime", () => {
  it("非法时间返回空串，近期时间给相对描述", () => {
    expect(formatProjectTime("")).toBe("")
    expect(formatProjectTime("not-a-date")).toBe("")
    expect(formatProjectTime(new Date(Date.now() - 30_000).toISOString())).toBe("刚刚")
    expect(formatProjectTime(new Date(Date.now() - 2 * 3600_000).toISOString())).toBe("2 小时前")
  })
})
