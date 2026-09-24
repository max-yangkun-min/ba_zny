import { renderToStaticMarkup } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { KnowledgeBase } from "@/agent/schemas/knowledge-base"

const hookState = vi.hoisted(() => ({
  data: [] as KnowledgeBase[],
  loading: false,
  error: null as Error | null,
}))
const navigateMock = vi.hoisted(() => vi.fn())

vi.mock("@/agent/hooks/use-registry", () => ({
  useKnowledgeBases: () => ({ ...hookState, refetch: vi.fn() }),
}))
vi.mock("wouter", () => ({ useLocation: () => ["/knowledge", navigateMock] }))
vi.mock("@/agent/api/registry", () => ({
  knowledgeApi: { list: vi.fn(), listMarket: vi.fn(async () => []), install: vi.fn() },
}))

import { KnowledgeBasesContent } from "./KnowledgeBasesPage"

function renderContent() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <KnowledgeBasesContent />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  hookState.data = []
  hookState.loading = false
  hookState.error = null
})

describe("知识库页", () => {
  it("展示名称、可见性、描述兜底与索引进度", () => {
    hookState.data = [
      {
        id: 7,
        name: "简历",
        visibility: "private",
        description: null,
        doc_count: 18,
        ready_count: 18,
      },
      { id: 8, name: "产品手册", visibility: "public", description: "全线产品资料", doc_count: 4 },
    ]

    const html = renderContent()

    expect(html).toContain("简历")
    expect(html).toContain("私有")
    expect(html).toContain("暂无描述")
    expect(html).toContain("18/18 份文档已索引")
    expect(html).toContain("已上架")
    expect(html).toContain("4 份文档")
  })

  it("空态引导去能力中心创建", () => {
    expect(renderContent()).toContain("还没有可用的知识库")
  })

  it("加载失败给出重试", () => {
    hookState.error = new Error("boom")
    expect(renderContent()).toContain("知识库列表暂时无法读取")
  })
})
