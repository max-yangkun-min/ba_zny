import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import {
  FactoryDraftsLoading,
  FactoryRecentProjectsLoading,
  FactoryTemplateDetailLoading,
  FactoryTemplatesLoading,
} from "./AppDevPage"

describe("软件工厂首页加载骨架", () => {
  it.each([
    ["草稿", FactoryDraftsLoading],
    ["最近项目", FactoryRecentProjectsLoading],
    ["模板中心", FactoryTemplatesLoading],
    ["模板详情", FactoryTemplateDetailLoading],
  ])("%s 数据返回前显示可感知的骨架", (label, Component) => {
    const html = renderToStaticMarkup(<Component />)

    expect(html).toContain(`aria-label="正在加载${label}"`)
    expect(html).toContain("animate-pulse")
    expect(html).not.toContain("还没有")
  })
})
