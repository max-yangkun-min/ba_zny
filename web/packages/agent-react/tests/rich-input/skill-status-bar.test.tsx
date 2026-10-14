// @vitest-environment jsdom

import { act } from "react"
import { type RichInputServices, RichInputServicesProvider } from "../../src/chat/runtime/input-services"
import { SkillStatusBar } from "../../src/rich-input/SkillStatusBar"
import { ChatTestProviders, resetTestEnvironment, setTestRenderMode } from "../chat/test-harness"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

const skillStats = { installed: 3, remoteConfigured: true, remoteConnected: true }

const services: RichInputServices = {
  useSkillStats: () => ({
    data: {
      installed_skill_count: skillStats.installed,
      loaded_skill_count: 1,
      loaded_skill_names: [],
      remote_configured: skillStats.remoteConfigured,
      remote_connected: skillStats.remoteConnected,
    },
    loading: false,
    error: null,
  }),
  useSessionSkills: () => ({
    data: [
      { skill_id: "platform-helper", display_name: "Platform helper", description: "", local: true, builtin: true },
      { skill_id: "my-skill", display_name: "我的技能", description: "", local: true, builtin: false },
    ],
    loading: false,
    error: null,
  }),
  useContextStats: () => ({ data: undefined, loading: false, error: true }),
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  resetTestEnvironment()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function ui(sessionId: string, onOpenSkills?: () => void) {
  return (
    <ChatTestProviders>
      <RichInputServicesProvider value={services}>
        <SkillStatusBar sessionId={sessionId} onOpenSkills={onOpenSkills} />
      </RichInputServicesProvider>
    </ChatTestProviders>
  )
}

async function render(sessionId = "s1", onOpenSkills?: () => void) {
  await act(async () => {
    root.render(ui(sessionId, onOpenSkills))
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe("SkillStatusBar", () => {
  it("「已安装 N 个技能」是一处导航，点击去技能页", async () => {
    const open = vi.fn()
    await render("s1", open)

    const installed = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已安装 3 个技能"),
    )
    expect(installed).toBeTruthy()
    act(() => installed?.click())
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("「已加载 N 个技能」保持状态语义，点了不导航", async () => {
    const open = vi.fn()
    await render("s1", open)

    const loaded = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已加载"),
    )
    // 已加载是本次会话真正生效的技能，只显示状态，没有导航或旧源同步。
    expect(loaded).toBeUndefined()
    expect(container.querySelector('[aria-label="同步技能"]')).toBeNull()
    expect(container.textContent).toContain("已加载 1 个技能")
    expect(open).not.toHaveBeenCalled()
  })

  it("宿主没给导航能力时不渲染成链接，只显示文本", async () => {
    await render("s1")
    const installed = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已安装 3 个技能"),
    )
    expect(installed).toBeUndefined()
    expect(container.textContent).toContain("已安装 3 个技能")
  })
})

it("普通和精简视角隐藏内置技能及数量，切到开发者视角立即恢复", async () => {
  await render()
  expect(container.textContent).toContain("已加载 1 个技能")
  expect(container.textContent).toContain("我的技能")
  expect(container.textContent).not.toContain("Platform helper")
  expect(container.textContent).not.toContain("上下文统计不可用")
  setTestRenderMode("developer")
  act(() => root.render(ui("s1")))
  expect(container.textContent).toContain("已加载 2 个技能")
  expect(container.textContent).toContain("Platform helper")
  expect(container.textContent).toContain("上下文统计不可用")
  setTestRenderMode("lite")
  act(() => root.render(ui("s1")))
  expect(container.textContent).toContain("已加载 1 个技能")
  expect(container.textContent).not.toContain("Platform helper")
  expect(container.textContent).not.toContain("上下文统计不可用")
})
