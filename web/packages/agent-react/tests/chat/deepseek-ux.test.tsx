// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import {
  ChatLoadingIndicator,
  formatLoadingElapsed,
  resolveLoadingStageLabel,
} from "../../src/chat/ChatLoadingIndicator"
import {
  CHAT_COLUMN_WIDTH_STORAGE_KEY,
  ChatColumnResizeRails,
  clampChatColumnWidth,
  DEFAULT_CHAT_COLUMN_WIDTH,
  getChatColumnWidth,
  MAX_CHAT_COLUMN_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  resetChatColumnWidth,
  setChatColumnWidth,
  useChatColumnWidth,
} from "../../src/chat/chat-column-width"
import { collectDeliveredFiles } from "../../src/chat/FileDeliveryCards"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe("chat-column-width", () => {
  beforeEach(() => {
    window.localStorage.removeItem(CHAT_COLUMN_WIDTH_STORAGE_KEY)
    resetChatColumnWidth()
  })

  it("clamps column width to min, max, and container clearance", () => {
    expect(clampChatColumnWidth(500)).toBe(MIN_CHAT_COLUMN_WIDTH)
    expect(clampChatColumnWidth(1600)).toBe(MAX_CHAT_COLUMN_WIDTH)
    expect(clampChatColumnWidth(1000, 900)).toBe(828)
    expect(clampChatColumnWidth(900, 650)).toBe(MIN_CHAT_COLUMN_WIDTH)
  })

  it("persists width to localStorage and resets to default", () => {
    expect(getChatColumnWidth()).toBe(DEFAULT_CHAT_COLUMN_WIDTH)
    setChatColumnWidth(920)
    expect(getChatColumnWidth()).toBe(920)
    expect(window.localStorage.getItem(CHAT_COLUMN_WIDTH_STORAGE_KEY)).toBe("920")

    resetChatColumnWidth()
    expect(getChatColumnWidth()).toBe(DEFAULT_CHAT_COLUMN_WIDTH)
  })

  it("keeps default width when disabled without reacting to stored width", () => {
    setChatColumnWidth(960)
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    function Probe({ enabled }: { enabled: boolean }) {
      const { width } = useChatColumnWidth(enabled)
      return <span data-width={width} />
    }
    act(() => {
      root.render(<Probe enabled={false} />)
    })
    expect(container.querySelector("span")?.getAttribute("data-width")).toBe(
      String(DEFAULT_CHAT_COLUMN_WIDTH),
    )
    act(() => {
      root.render(<Probe enabled />)
    })
    expect(container.querySelector("span")?.getAttribute("data-width")).toBe("960")
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it("renders symmetric resize rails and resets on double click", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    let resets = 0
    const containerRef = { current: container }

    act(() => {
      root.render(
        <ChatColumnResizeRails
          containerRef={containerRef}
          effectiveWidth={860}
          onWidthChange={() => {}}
          onReset={() => {
            resets += 1
          }}
        />,
      )
    })

    const leftRail = container.querySelector('[data-testid="chat-column-resize-left"]')
    const rightRail = container.querySelector('[data-testid="chat-column-resize-right"]')
    expect(leftRail).not.toBeNull()
    expect(rightRail).not.toBeNull()

    act(() => {
      rightRail?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
    })
    expect(resets).toBe(1)

    act(() => {
      root.unmount()
    })
    container.remove()
  })
})

describe("ChatLoadingIndicator", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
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

  it("formats elapsed clock across sub-10s, seconds, and minutes", () => {
    expect(formatLoadingElapsed(340)).toBe("0.3s")
    expect(formatLoadingElapsed(9_850)).toBe("9.9s")
    expect(formatLoadingElapsed(14_200)).toBe("14s")
    expect(formatLoadingElapsed(65_000)).toBe("1m05s")
  })

  it("resolves stage-aware loading labels", () => {
    expect(resolveLoadingStageLabel({ preparing: true, elapsedMs: 300 })).toBe(
      "消息已送达，正在准备环境…",
    )
    expect(resolveLoadingStageLabel({ preparing: true, elapsedMs: 2_000 })).toBe(
      "正在准备可用工具…",
    )
    expect(resolveLoadingStageLabel({ preparing: false, elapsedMs: 500 })).toBe("正在生成中…")
    expect(
      resolveLoadingStageLabel({
        preparing: false,
        elapsedMs: 500,
        activeToolLabel: "正在执行命令…",
      }),
    ).toBe("正在执行命令…")
  })

  it("renders shimmer label and live elapsed badge", () => {
    act(() => {
      root.render(<ChatLoadingIndicator preparing startedAtMs={Date.now() - 400} />)
    })
    const indicator = container.querySelector('[data-testid="chat-loading-indicator"]')
    const elapsed = container.querySelector('[data-testid="chat-loading-elapsed"]')
    expect(indicator?.textContent).toContain("消息已送达，正在准备环境…")
    expect(elapsed?.textContent).toMatch(/^\d+\.\ds$/)
  })
})

describe("collectDeliveredFiles", () => {
  const sessionId = "sess-1"

  function makeTool(
    id: string,
    name: string,
    filePath: string,
    status: ToolCallInfo["status"] = "done",
  ): ToolCallInfo {
    return {
      id,
      name,
      status,
      arguments: JSON.stringify({ file_path: filePath }),
    }
  }

  it("collects Write as created and Edit/MultiEdit as modified, deduplicating by path", () => {
    const tools: ToolCallInfo[] = [
      makeTool("t1", "Write", `/root/智能助手工作空间/${sessionId}/reports/q3.xlsx`),
      makeTool("t2", "Edit", `/root/智能助手工作空间/${sessionId}/reports/q3.xlsx`),
      makeTool("t3", "MultiEdit", "src/summary.md"),
      makeTool("t4", "Write", "reports/.hidden.txt"),
      makeTool("t5", "Write", "draft.md", "pending"),
    ]

    const files = collectDeliveredFiles(tools, sessionId)
    expect(files).toEqual([
      { relPath: "reports/q3.xlsx", name: "q3.xlsx", changeKind: "created" },
      { relPath: "src/summary.md", name: "summary.md", changeKind: "modified" },
    ])
  })

  it("excludes paths already covered by postChatFollowup final_artifacts", () => {
    const tools: ToolCallInfo[] = [
      makeTool("t1", "Write", "reports/q3.xlsx"),
      makeTool("t2", "Edit", "notes/todo.md"),
    ]
    const files = collectDeliveredFiles(tools, sessionId, new Set(["reports/q3.xlsx"]))
    expect(files).toEqual([
      { relPath: "notes/todo.md", name: "todo.md", changeKind: "modified" },
    ])
  })
})
