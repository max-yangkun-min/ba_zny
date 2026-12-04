import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { Router } from "wouter"
import {
  FactoryRecentProjectsLoading,
  FactoryTemplateDetailLoading,
  FactoryTemplatesLoading,
} from "./factory-loading"
import type { ComponentProps } from "react"
import type { ChatInput } from "@/agent/chat-host/ChatInput"
import { SoftwareFactoryTemplateCenter } from "./SoftwareFactoryTemplateCenter"

let composer: ComponentProps<typeof ChatInput>
const { createRequest } = vi.hoisted(() => ({ createRequest: vi.fn() }))
vi.mock("@/agent/chat-host/ChatInput", () => ({
  ChatInput: (props: ComponentProps<typeof ChatInput>) => {
    composer = props
    return createElement("textarea", { "aria-label": "描述你想要的软件" })
  },
}))
vi.mock("@/agent", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/agent")>(),
  apiFetchResponse: createRequest,
}))
vi.mock("./factory-session", () => ({ registerInitializingFactorySession: vi.fn() }))
vi.mock("wouter", async (importOriginal) => ({
  ...await importOriginal<typeof import("wouter")>(),
  useLocation: () => ["/projects", vi.fn()],
}))
vi.mock("@/agent/lib/pack-copy", () => ({ useCopy: () => "软件工厂首页标题" }))

describe("软件工厂首页加载骨架", () => {
  it.each([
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

describe("软件工厂首页与模板中心的项目展示", () => {
  const noop = () => {}
  const project = {
    id: 1,
    name: "普通示例",
    description: "",
    workspace_path: "/root/example",
    status: "stopped" as const,
    created_at: "",
    updated_at: "",
    is_favorite: false,
  }

  function renderCenter(showHomeContent: boolean) {
    return renderToStaticMarkup(
      <Router ssrPath={showHomeContent ? "/projects" : "/projects/templates"}>
        <QueryClientProvider client={new QueryClient()}>
          <SoftwareFactoryTemplateCenter
            showHomeContent={showHomeContent}
            onImport={noop}
            templates={[]}
            templatesLoading={false}
            templatesError={false}
            projects={[project, { ...project, id: 2, name: "置顶示例", is_favorite: true }]}
            projectsLoading={false}
            taskSummaryByProjectId={new Map()}
            onOpenProject={noop}
            onOpenProjects={noop}
            onSelectTemplate={noop}
            onOpenTemplateDetail={noop}
            draftRequirement=""
            onDraftRequirementChange={noop}
            onPromptChip={noop}
          />
        </QueryClientProvider>
      </Router>,
    )
  }

  it("首页在最近项目中展示所有项目", () => {
    const html = renderCenter(true)
    const recentSection = html.indexOf('aria-label="最近项目"')
    expect(recentSection).toBeGreaterThan(0)
    expect(html).toContain("描述你想要的软件")
    expect(html).toContain("导入项目")
    expect(html).not.toContain('aria-label="置顶项目"')
    expect(html.slice(recentSection)).toContain("普通示例")
    expect(html.slice(recentSection)).toContain("置顶示例")
  })

  it.each([false, true])("sends skill refs with the project creation request (prepare upload: %s)", async (prepareUpload) => {
    createRequest.mockClear()
    createRequest.mockResolvedValueOnce(Response.json({ id: 12, initialization_session_id: "factory-session" }))
    renderCenter(true)
    const refs = [{ provider: "skill" as const, id: "unit/report", label: "整理报告" }]
    const text = "@整理报告 生成项目"

    const target = prepareUpload ? await composer.ensureSession?.(text, { refs }) : undefined
    expect(await composer.onSend(text, {
      refs, targetSessionId: typeof target === "object" ? target.sessionId : undefined,
    })).toBe(true)

    expect(createRequest).toHaveBeenCalledTimes(1)
    const body = createRequest.mock.calls[0][1].body as FormData
    expect(body.get("original_requirement")).toBe(text)
    expect(JSON.parse(String(body.get("refs")))).toEqual(refs)
  })

  it("模板中心只展示从模板开始区块", () => {
    const html = renderCenter(false)
    expect(html).toContain("从模板开始")
    expect(html).not.toContain("软件工厂首页标题")
    expect(html).not.toContain("描述你想要的软件")
    expect(html).not.toContain("值班排班系统")
    expect(html).not.toContain("导入项目")
    expect(html).not.toContain("最近项目")
    expect(html).not.toContain("置顶示例")
    expect(html).not.toContain("查看全部")
  })
})
