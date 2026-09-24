import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { ContextProjectionData } from "@blade-hq/agent-client/internal"
import { ContextCard, ContextGroupCard } from "../src/components/ContextCard"

function contextFixture(kind: string, key: string): ContextProjectionData {
  return {
    context_kind: kind,
    context_key: key,
    context_name: key,
    context_order: 300,
    context_action: "published",
    context_revision: `sha256:${key}`,
    sources: [],
  }
}

describe("ContextCard", () => {
  it("renders a business-facing card collapsed by default", () => {
    const { container } = render(
      <ContextCard
        context={{
          context_kind: "skill-catalog",
          context_key: "available-skills",
          context_name: "skill-catalog",
          context_order: 200,
          context_action: "published",
          context_revision: "sha256:skills",
          sources: [],
        }}
      />,
    )

    expect(screen.getByText("可用能力")).toBeTruthy()
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(false)
    expect(container.textContent).not.toMatch(/published|revision|source\.kind/)
  })
})

describe("嵌套的分组卡片", () => {
  it("分组展开时不把收起的子卡片箭头一起转过来", () => {
    const contexts = [
      contextFixture("runtime-context", "working-directory"),
      contextFixture("date-info", "today"),
    ]
    const { container } = render(<ContextGroupCard contexts={contexts} />)
    const html = container.innerHTML

    // 外层和内层各自具名，Tailwind 的 group-open 不会互相命中；
    // 无名 group 时外层一展开会把里面所有收起的子卡片箭头也转过来。
    expect(html).toContain("group/context-group")
    expect(html).toContain("group/context-card")
    expect(html).toContain("group-open/context-group:rotate-180")
    expect(html).toContain("group-open/context-card:rotate-180")

    // 打包样式表那侧的同一个问题（`.blade-chat-context-card[open] .chevron`
    // 后代选择器）在 src/style.css 里收窄成了直接子代选择器，那是纯 CSS 字符串
    // 改动，读一眼就能确认，不在这里配断言。
  })
})
