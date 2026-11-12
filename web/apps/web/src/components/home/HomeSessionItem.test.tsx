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

function render(
  session: SessionInfo,
  isActive = false,
  props: { personalAgentRole?: "main" | "worker" | "display" | null; showInitiator?: boolean } = {},
) {
  act(() => {
    root.render(
      <HomeSessionItem
        session={session}
        isActive={isActive}
        isEditing={false}
        titleDraft=""
        titleSaving={false}
        personalAgentRole={props.personalAgentRole ?? null}
        showInitiator={props.showInitiator ?? false}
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
    expect(svgClasses.some((className) => className.split(/\s+/).includes("fill-primary"))).toBe(false)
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

  it("分组内会话的操作按钮仍沿用悬停显示，不因分组归属而常驻", () => {
    act(() => {
      root.render(
        <HomeSessionItem
          session={baseSession({ intent: "分组会话", chat_group_id: "group-1" })}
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
          currentGroupId="group-1"
          onMove={async () => {}}
        />,
      )
    })

    const actions = container.querySelector(".hover-row-actions")
    expect(actions).not.toBeNull()
    expect(actions?.getAttribute("data-visible")).toBeNull()
    expect(actions?.classList.contains("opacity-100")).toBe(false)
  })

  it("个人助手会话的标题不暴露内部会话 ID，只显示后面的标题", () => {
    render(
      baseSession({
        intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 我的助手",
        initiator: "sdk",
        solution_id: "personal-assistant",
        biz_role_id: "main",
      }),
    )

    expect(container.textContent).toContain("我的助手")
    expect(container.textContent).not.toContain("99655a62")
    expect(container.textContent).not.toContain("personal-agent:")
  })

  it("initiator 是 ui 的历史个人助手会话同样去掉内部 ID", () => {
    // 真实数据：PA 早期会话的 initiator 是 ui 而不是 sdk（2026-1014-1032-hpne0yl4）。
    render(
      baseSession({
        intent: "personal-agent:2732cf7c-c4d0-4634-ac40-11257a4f8e90 我的助手",
        initiator: "ui",
        solution_id: "personal-assistant",
        biz_role_id: "main",
      }),
    )

    expect(container.textContent).toContain("我的助手")
    expect(container.textContent).not.toContain("2732cf7c")
    expect(container.textContent).not.toContain("personal-agent:")
  })

  it("标题里带中点等字符的个人助手会话也能正常取出标题", () => {
    render(
      baseSession({
        intent: "personal-agent:0f35f39c-b1d5-46a7-b885-1ff5d8b43975 feishu · oc_dbb09b245",
        initiator: "ui",
        solution_id: "personal-assistant",
        biz_role_id: "main",
      }),
    )

    expect(container.textContent).toContain("feishu · oc_dbb09b245")
    expect(container.textContent).not.toContain("0f35f39c")
  })

  it("initiator 是 ui 的个人助手会话也显示主会话标签", () => {
    render(
      baseSession({
        intent: "personal-agent:2732cf7c-c4d0-4634-ac40-11257a4f8e90 我的助手",
        initiator: "ui",
        solution_id: "personal-assistant",
        biz_role_id: "main",
      }),
      false,
      { personalAgentRole: "main", showInitiator: true },
    )

    expect(container.textContent).toContain("主会话")
    expect(container.textContent).not.toContain("SDK")
  })

  it("主题内按角色显示业务语言标签，取代原来的 SDK 标签", () => {
    render(
      baseSession({
        intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 我的助手",
        initiator: "sdk",
        solution_id: "personal-assistant",
        biz_role_id: "worker",
      }),
      false,
      { personalAgentRole: "worker", showInitiator: true },
    )

    expect(container.textContent).toContain("派遣任务")
    expect(container.textContent).not.toContain("SDK")
    expect(container.textContent).not.toContain("worker")
  })

  it("非个人助手的 SDK 会话仍显示 SDK 标签", () => {
    render(
      baseSession({ intent: "自动化会话", initiator: "sdk", solution_id: "general_chat" }),
      false,
      { showInitiator: true },
    )

    expect(container.textContent).toContain("SDK")
  })

  it("操作按钮收敛为单个「更多操作」菜单入口，不再平铺多个图标挤占标题宽度", () => {
    render(baseSession({ status: "completed", intent: "季度报告" }))

    const actions = container.querySelector(".hover-row-actions")
    const actionButtons = actions ? Array.from(actions.querySelectorAll("button")) : []
    expect(actionButtons).toHaveLength(1)
    expect(actionButtons[0]?.getAttribute("aria-label")).toBe("更多操作")
  })

  it("角色标签不影响状态图标：running 仍转圈", () => {
    render(
      baseSession({
        intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 我的助手",
        initiator: "sdk",
        solution_id: "personal-assistant",
        biz_role_id: "main",
        status: "running",
      }),
      false,
      { personalAgentRole: "main", showInitiator: true },
    )

    expect(container.querySelector(".animate-spin")).not.toBeNull()
    expect(container.textContent).toContain("主会话")
  })
})
