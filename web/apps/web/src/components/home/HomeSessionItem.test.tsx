// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionInfo } from "@/agent"
import { HomeSessionItem } from "./HomeSessionItem"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // session-utils 经 @/agent/components/session 间接拉到 ui-store 的系统主题
  // 监听，jsdom 默认没有 matchMedia；这段要在任何 import 解析之前跑。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub，不需要完整类型
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

let container: HTMLDivElement
let root: Root

function baseSession(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    id: "sess-1",
    intent: "",
    status: "created",
    created_at: "2026-08-17T00:00:00Z",
    updated_at: "2026-08-17T00:00:00Z",
    ...overrides,
  }
}

function render(session: SessionInfo, isActive = false) {
  act(() => {
    root.render(
      <HomeSessionItem
        session={session}
        isActive={isActive}
        isEditing={false}
        titleDraft=""
        titleSaving={false}
        onNavigate={() => {}}
        onBeginEdit={() => {}}
        onCancelEdit={() => {}}
        onDraftChange={() => {}}
        onSaveTitle={() => {}}
        onTogglePin={() => {}}
        onConfirmDelete={async () => {}}
      />,
    )
  })
}

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("HomeSessionItem", () => {
  it("running 时显示转圈，不管标题生成好没好——这就是「正在工作」的标记", () => {
    render(baseSession({ status: "running", intent: "" }))

    const spinner = container.querySelector(".animate-spin")
    expect(spinner).not.toBeNull()
    // 用 success 色而不是灰色/primary：灰色转圈会让人以为卡住了。
    // SVG 的 className 是 SVGAnimatedString，不是普通字符串，得用 getAttribute。
    expect(spinner?.getAttribute("class")).toContain("swf-success")
    expect(container.textContent).toContain("未命名对话")
  })

  it("标题已经生成，running 期间图标仍然转圈（工作没结束）", () => {
    render(baseSession({ status: "running", intent: "季度报告" }))

    expect(container.querySelector(".animate-spin")).not.toBeNull()
    expect(container.textContent).toContain("季度报告")
  })

  it("会话结束后不再转圈，标题仍为空时兜底显示未命名对话", () => {
    render(baseSession({ status: "completed", intent: "" }))

    expect(container.querySelector(".animate-spin")).toBeNull()
    expect(container.textContent).toContain("未命名对话")
  })

  it("waiting_for_input 用输入光标图标表示，不转圈", () => {
    render(baseSession({ status: "waiting_for_input", intent: "季度报告" }))

    expect(
      container.querySelector("svg.text-\\[hsl\\(var\\(--swf-warning\\)\\)\\]"),
    ).not.toBeNull()
    expect(container.querySelector(".animate-spin")).toBeNull()
  })

  it("waiting_for_input 优先于 running 显示", () => {
    render(baseSession({ status: "waiting_for_input", intent: "" }))

    expect(
      container.querySelector("svg.text-\\[hsl\\(var\\(--swf-warning\\)\\)\\]"),
    ).not.toBeNull()
    expect(container.querySelector(".animate-spin")).toBeNull()
  })

  it("置顶会话仍显示 running 状态图标，不被置顶标记覆盖", () => {
    render(baseSession({ status: "running", intent: "", is_pinned: true }))

    expect(container.querySelector(".animate-spin")).not.toBeNull()
    const svgClasses = Array.from(container.querySelectorAll("svg"), (svg) => svg.getAttribute("class") ?? "")
    expect(svgClasses.some((className) => className.includes("fill-[hsl(var(--primary))"))).toBe(false)
  })

  it("置顶会话仍显示等待输入状态图标", () => {
    render(baseSession({ status: "waiting_for_input", intent: "季度报告", is_pinned: true }))

    const svgClasses = Array.from(container.querySelectorAll("svg"), (svg) => svg.getAttribute("class") ?? "")
    expect(svgClasses.some((className) => className.includes("swf-warning"))).toBe(true)
  })

  it("置顶普通会话仍显示普通会话图标", () => {
    render(baseSession({ status: "completed", intent: "季度报告", is_pinned: true }))

    const svgClasses = Array.from(container.querySelectorAll("svg"), (svg) => svg.getAttribute("class") ?? "")
    expect(svgClasses.some((className) => className.includes("muted-foreground"))).toBe(true)
  })

  it("当前置顶会话额外显示置顶标记，但不覆盖状态图标", () => {
    render(baseSession({ status: "running", intent: "季度报告", is_pinned: true }), true)

    expect(container.querySelector(".animate-spin")).not.toBeNull()
    expect(container.querySelector('[aria-label="已置顶"]')).not.toBeNull()
  })

  it("项目内会话的操作按钮仍沿用悬停显示，不因项目归属而常驻", () => {
    act(() => {
      root.render(
        <HomeSessionItem
          session={baseSession({ intent: "项目会话", chat_project_id: "project-1" })}
          isActive={false}
          isEditing={false}
          titleDraft=""
          titleSaving={false}
          onNavigate={() => {}}
          onBeginEdit={() => {}}
          onCancelEdit={() => {}}
          onDraftChange={() => {}}
          onSaveTitle={() => {}}
          onTogglePin={() => {}}
          onConfirmDelete={async () => {}}
          currentProjectId="project-1"
          onMove={async () => {}}
        />,
      )
    })

    const actions = container.querySelector(".hover-row-actions")
    expect(actions).not.toBeNull()
    expect(actions?.getAttribute("data-visible")).toBeNull()
    expect(actions?.classList.contains("opacity-100")).toBe(false)
  })
})
