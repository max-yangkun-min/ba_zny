// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BackgroundTask } from "@blade-hq/agent-client/internal"
import { backgroundTaskDismissals } from "../../src/chat/runtime/background-task-dismissals"
import { type RichInputServices, RichInputServicesProvider } from "../../src/chat/runtime/input-services"
import { BackgroundTasksPill } from "../../src/rich-input/BackgroundTasksPill"
import { ChatTestProviders } from "../chat/test-harness"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

const tasksState = { tasks: [] as BackgroundTask[] }
const services: RichInputServices = {
  useBackgroundTasks: () => ({ data: tasksState.tasks, loading: false, error: null }),
}

function task(id: string, status: BackgroundTask["status"], startedAt = 1_000): BackgroundTask {
  return {
    id,
    command: `run ${id}`,
    description: `任务 ${id}`,
    status,
    elapsed_seconds: 1,
    started_at: startedAt,
  }
}

let container: HTMLDivElement
let root: Root

function render() {
  act(() => {
    root.render(
      <ChatTestProviders>
        <RichInputServicesProvider value={services}>
          <BackgroundTasksPill sessionId="s1" />
        </RichInputServicesProvider>
      </ChatTestProviders>,
    )
  })
}

function click(element: Element | null | undefined) {
  if (!element) throw new Error("element not found")
  act(() => {
    ;(element as HTMLElement).click()
  })
}

/** 入口按钮永远是第一个 button。 */
function entryButton() {
  return container.querySelector("button")
}

function historyToggle() {
  return Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("历史后台任务"),
  )
}

beforeEach(() => {
  backgroundTaskDismissals.reset()
  tasksState.tasks = []
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

describe("后台任务入口", () => {
  it("一个后台任务都没有时不占位置", () => {
    render()

    expect(container.innerHTML).toBe("")
  })

  it("角标只数运行中，异常和历史都不进这个数字", () => {
    tasksState.tasks = [
      task("bg-run", "running"),
      task("bg-gone", "lost"),
      task("bg-ok1", "succeeded"),
      task("bg-ok2", "succeeded"),
      task("bg-ok3", "cancelled"),
    ]
    render()

    expect(entryButton()?.textContent).toBe("1")
    expect(entryButton()?.getAttribute("aria-label")).toBe("后台任务，1 个运行中")
  })

  it("没有运行中但有异常时，用一个不带数字的圆点提示", () => {
    tasksState.tasks = [task("bg-gone", "lost"), task("bg-ok", "succeeded")]
    render()

    expect(entryButton()?.textContent).toBe("")
    expect(container.querySelector("[data-attention-dot]")).not.toBeNull()
    expect(entryButton()?.getAttribute("aria-label")).toBe("后台任务，1 个需要关注")
  })

  it("只剩历史时角标和圆点都不出现，但入口还在", () => {
    tasksState.tasks = [task("bg-ok", "succeeded")]
    render()

    expect(entryButton()).not.toBeNull()
    expect(entryButton()?.textContent).toBe("")
    expect(container.querySelector("[data-attention-dot]")).toBeNull()
    expect(entryButton()?.getAttribute("aria-label")).toBe("后台任务，1 条历史")
  })
})

describe("卡片信息层级", () => {
  it("先读到描述，任务 ID 退到后面", () => {
    tasksState.tasks = [
      {
        id: "bg-abc123",
        command: "npm run dev",
        description: "启动本地预览服务",
        status: "running",
        elapsed_seconds: 1,
        started_at: 1_000,
      },
    ]
    render()
    click(entryButton())

    const text = container.textContent ?? ""
    expect(text).toContain("启动本地预览服务")
    expect(text.indexOf("启动本地预览服务")).toBeLessThan(text.indexOf("bg-abc123"))
  })

  it("没有描述时退回命令，仍然不把 ID 顶到前面", () => {
    tasksState.tasks = [
      {
        id: "bg-abc123",
        command: "npm run dev",
        status: "running",
        elapsed_seconds: 1,
        started_at: 1_000,
      },
    ]
    render()
    click(entryButton())

    const text = container.textContent ?? ""
    expect(text).toContain("npm run dev")
    expect(text.indexOf("npm run dev")).toBeLessThan(text.indexOf("bg-abc123"))
  })
})

describe("隐藏最后一条异常", () => {
  beforeEach(() => {
    // 关键组合：没有运行中的任务垫着，隐藏之后主区会变空。
    tasksState.tasks = [task("bg-gone", "lost", 2_000), task("bg-ok", "succeeded", 1_000)]
    render()
    click(entryButton())
    click(
      Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("隐藏"),
      ),
    )
  })

  it("被隐藏的任务真的从面板里消失，不会因为主区变空又被历史铺开", () => {
    expect(container.textContent).not.toContain("任务 bg-gone")
    expect(container.textContent).not.toContain("平台重启后跟丢了")
    expect(historyToggle()?.getAttribute("aria-expanded")).toBe("false")
    expect(container.textContent).toContain("历史后台任务（2）")
  })

  it("角标也跟着不再提示", () => {
    expect(container.querySelector("[data-attention-dot]")).toBeNull()
    expect(entryButton()?.getAttribute("aria-label")).toBe("后台任务，2 条历史")
  })

  it("用户仍然可以自己点开历史找回它", () => {
    click(historyToggle())

    expect(container.textContent).toContain("任务 bg-gone")
  })
})

describe("全是历史时", () => {
  beforeEach(() => {
    tasksState.tasks = [task("bg-ok", "succeeded", 2_000), task("bg-stopped", "cancelled", 1_000)]
    render()
    click(entryButton())
  })

  it("历史直接铺开，不用再点一次折叠条", () => {
    expect(historyToggle()?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("任务 bg-ok")
    expect(container.textContent).toContain("任务 bg-stopped")
  })

  it("不说“没有正在运行的后台任务”这种废话", () => {
    expect(container.textContent).not.toContain("没有正在运行")
  })

  it("展开的历史仍然可以自己收起来", () => {
    click(historyToggle())

    expect(historyToggle()?.getAttribute("aria-expanded")).toBe("false")
    expect(container.textContent).not.toContain("任务 bg-ok")
  })
})

describe("展开后的面板", () => {
  beforeEach(() => {
    tasksState.tasks = [
      task("bg-run", "running", 3_000),
      task("bg-gone", "lost", 2_000),
      task("bg-ok", "succeeded", 1_000),
    ]
    render()
    click(entryButton())
  })

  it("主区显示运行中和异常，已完成的收进折叠的历史里", () => {
    expect(container.textContent).toContain("任务 bg-run")
    expect(container.textContent).toContain("任务 bg-gone")
    expect(container.textContent).not.toContain("任务 bg-ok")
    expect(container.textContent).toContain("历史后台任务（1）")
  })

  it("lost 说成状态未知，并说明进程可能还活着", () => {
    expect(container.textContent).toContain("状态未知")
    expect(container.textContent).not.toContain("lost")
    expect(container.textContent).toContain("平台重启后跟丢了，程序可能仍在运行")
  })

  it("点开历史才显示历史任务", () => {
    expect(historyToggle()?.getAttribute("aria-expanded")).toBe("false")

    click(historyToggle())

    expect(historyToggle()?.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("任务 bg-ok")
  })

  it("只有还能停的任务给停止按钮", () => {
    const stopButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
      button.textContent?.includes("停止"),
    )

    expect(stopButtons).toHaveLength(1)
  })

  it("「隐藏」把异常挪进历史，而不是让它彻底消失", () => {
    const dismiss = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("隐藏"),
    )

    click(dismiss)

    expect(container.textContent).not.toContain("平台重启后跟丢了")
    expect(container.textContent).toContain("历史后台任务（2）")
    click(historyToggle())
    expect(container.textContent).toContain("任务 bg-gone")
  })
})
