// @vitest-environment jsdom

import type { BladeClient, PostChatFollowup } from "@blade-hq/agent-client"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { resetAnalyticsForTests, setAnalyticsClient } from "../../lib/analytics"
import { BladeClientProvider } from "../../provider"
import { ResultFeedback } from "./ResultFeedback"

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
})

const followup: PostChatFollowup = {
  assistant_entry_id: "assistant-1",
  suggestions: [],
  feedback_eligible: true,
  feedback_scope: "latest_result",
}

describe("ResultFeedback", () => {
  beforeEach(() => {
    resetAnalyticsForTests()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  it("每次修改都上报 Server 返回的当前评分", async () => {
    let revision = 0
    const putResultFeedback = vi.fn(
      async (
        sessionId: string,
        assistantEntryId: string,
        body: { helpful: boolean; reason?: string | null },
      ) => {
        revision += 1
        return {
          session_id: sessionId,
          assistant_entry_id: assistantEntryId,
          surface: "chat" as const,
          project_id: null,
          helpful: body.helpful,
          reason: body.reason ?? null,
          created_at: "2026-08-12T00:00:00Z",
          updated_at: `2026-08-12T00:0${revision}:00Z`,
        }
      },
    )
    const client = {
      sessions: { putResultFeedback },
    } as unknown as BladeClient
    const capture = vi.fn()
    setAnalyticsClient({ capture })

    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <BladeClientProvider client={client}>
          <ResultFeedback sessionId="s1" followup={followup} isViewer={false} />
        </BladeClientProvider>,
      )
    })

    const findButton = (label: string) =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === label,
      )
    await act(async () => {
      findButton("有帮助")?.click()
      await Promise.resolve()
    })
    expect(putResultFeedback).toHaveBeenCalledTimes(1)
    await act(async () => {
      findButton("没帮助")?.click()
      await Promise.resolve()
    })
    expect(putResultFeedback).toHaveBeenCalledTimes(2)

    const submitted = capture.mock.calls.filter(
      ([eventName]) => eventName === "result_feedback_submitted",
    )
    expect(submitted).toHaveLength(2)
    expect(submitted.map(([, props]) => props.helpful)).toEqual([true, false])
    expect(submitted.map(([, props]) => props.feedback_updated_at)).toEqual([
      "2026-08-12T00:01:00Z",
      "2026-08-12T00:02:00Z",
    ])

    await act(async () => root.unmount())
    container.remove()
  })
})
