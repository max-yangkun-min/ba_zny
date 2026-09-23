import type { ChatMessage } from "@/agent"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: { renderMode: string }) => unknown) =>
    selector({ renderMode: "developer" }),
}))
import { SteppedMessageView } from "./center/SteppedMessageView"
import { FullscreenSteppedView } from "./fullscreen/FullscreenSteppedView"

const contextMessage: ChatMessage = {
  role: "assistant",
  content: "",
  kind: "context",
  entry_id: "context-runtime",
  loop_name: "root",
  status: "completed",
  context: {
    context_kind: "runtime-context",
    context_key: "session-runtime",
    context_name: "runtime-context",
    context_order: 300,
    context_action: "published",
    context_revision: "sha256:runtime",
    sources: [],
  },
}

describe("ship-attack Context rendering", () => {
  it.each([
    ["stepped", SteppedMessageView],
    ["fullscreen", FullscreenSteppedView],
  ])("%s view renders Context as a card", (_name, View) => {
    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <View
          messages={[contextMessage]}
          stepRanges={[]}
          steps={[]}
          isStreaming={false}
        />
      </QueryClientProvider>,
    )

    expect(html).toContain("当前工作环境")
    expect(html).toContain("已更新本次工作环境")
  })
})
