// @vitest-environment jsdom

import type { BladeClient, PostChatFollowup } from "@blade-hq/agent-client/internal"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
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
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  it("每次修改都保存当前评分", async () => {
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

    await act(async () => root.unmount())
    container.remove()
  })
})
