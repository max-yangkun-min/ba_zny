// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { isExternalKb, type KnowledgeBase, type KnowledgeBasePlatform } from "@/agent/schemas/knowledge-base"

vi.mock("@/agent/api/registry", () => ({
  knowledgeApi: { listPlatforms: vi.fn(async () => []) },
}))
// Radix 的 Dialog 走 portal，renderToStaticMarkup 拿不到里面的内容（会静默渲染成空串）。
// 换成直通的壳，被测的仍是弹窗自己的条件渲染。
vi.mock("@blade-hq/ui/composites/dialog", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    Dialog: Passthrough,
    DialogContent: Passthrough,
    DialogHeader: Passthrough,
    DialogTitle: Passthrough,
    DialogDescription: Passthrough,
  }
})

// Select 的选项在关闭时不渲染进 DOM（Radix 用 portal 挂到打开后的弹层），静态渲染同理拿不到。
vi.mock("@blade-hq/ui/composites/select", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    Select: Passthrough,
    SelectTrigger: Passthrough,
    SelectValue: Passthrough,
    SelectContent: Passthrough,
    SelectItem: Passthrough,
  }
})

import { KbSettingsDialog, buildKbSettingsPayload, isPlatformStillAvailable } from "./KbSettingsDialog"

const FORM = {
  name: "  产品手册  ",
  description: "全线产品资料",
  autoSearch: true,
  agentHint: "问参数先查这里",
  chunkMode: "fixed" as const,
  userDict: "毛利率\n客单价",
}

/** 预填缓存后同步渲染：静态渲染不会等 useQuery 的 promise。 */
function renderDialog(platforms: KnowledgeBasePlatform[], kb?: Partial<KnowledgeBase>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(["kb", "platforms"], platforms)
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <KbSettingsDialog open kb={kb as KnowledgeBase | undefined} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  )
}

describe("buildKbSettingsPayload", () => {
  it("本机库带上切片方式和词典，新建时 platform_id 为 null", () => {
    const payload = buildKbSettingsPayload(FORM, { editing: false, external: false, platformId: null })
    expect(payload).toEqual({
      name: "产品手册",
      description: "全线产品资料",
      auto_search: true,
      agent_hint: "问参数先查这里",
      chunk_mode: "fixed",
      user_dict: "毛利率\n客单价",
      platform_id: null,
    })
  })

  it("外部库整个不带 chunk_mode / user_dict——传过去 bh 会照收，但库其实跑在平台上", () => {
    const payload = buildKbSettingsPayload(FORM, { editing: false, external: true, platformId: 3 })
    expect(payload.platform_id).toBe(3)
    expect(payload).not.toHaveProperty("chunk_mode")
    expect(payload).not.toHaveProperty("user_dict")
  })

  it("编辑不带 platform_id：bh 的 CollectionUpdate 不收这个字段，存放位置也改不了", () => {
    const payload = buildKbSettingsPayload(FORM, { editing: true, external: false, platformId: 3 })
    expect(payload).not.toHaveProperty("platform_id")
    expect(payload.chunk_mode).toBe("fixed")
  })
})

describe("isExternalKb", () => {
  it.each([
    [undefined, false],
    [{ engine: undefined }, false],
    [{ engine: "local" }, false],
    [{ engine: "weknora" }, true],
  ])("%o → %s", (kb, expected) => {
    expect(isExternalKb(kb as never)).toBe(expected)
  })
})

describe("新建知识库弹窗", () => {
  it("没登记外部平台时不出现「存放位置」——默认部署就是这样", () => {
    expect(renderDialog([])).not.toContain("存放位置")
  })

  it("有探测通过的平台时列出它，并保留「Blade 内置」这一项", () => {
    const html = renderDialog([{ id: 1, engine: "weknora", name: "现场 WeKnora" }])
    expect(html).toContain("存放位置")
    expect(html).toContain("现场 WeKnora")
    expect(html).toContain("Blade 内置")
    // 默认仍是本机，选中外部得是用户的显式动作
    expect(html).toContain("文档在 Blade 本机切片和检索，不出网。")
  })
})

describe("isPlatformStillAvailable", () => {
  const rows: KnowledgeBasePlatform[] = [{ id: 1, engine: "weknora", name: "现场 WeKnora" }]

  it("没选平台（本机）永远有效", () => {
    expect(isPlatformStillAvailable(null, [])).toBe(true)
  })

  it("选中的平台还在列表里就有效", () => {
    expect(isPlatformStillAvailable(1, rows)).toBe(true)
  })

  it("平台被管理员删掉后失效——留着提交只会换来一句「创建失败」", () => {
    expect(isPlatformStillAvailable(1, [])).toBe(false)
    expect(isPlatformStillAvailable(1, [{ id: 2, engine: "weknora", name: "别的" }])).toBe(false)
  })
})

describe("编辑外部库", () => {
  it("不显示「存放位置」和「高级设置」——建完不能改，切片/词典也不归 Blade 管", () => {
    const html = renderDialog([{ id: 1, engine: "weknora", name: "现场 WeKnora" }], {
      id: 9,
      name: "现场资料",
      engine: "weknora",
      platform_id: 1,
      platform_name: "现场 WeKnora",
    })
    expect(html).not.toContain("存放位置")
    expect(html).not.toContain("高级设置")
  })

  it("本机库编辑时仍有「高级设置」", () => {
    const html = renderDialog([], { id: 9, name: "产品手册", engine: "local" })
    expect(html).toContain("高级设置")
  })
})
