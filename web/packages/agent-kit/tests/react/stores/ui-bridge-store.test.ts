import { beforeEach, describe, expect, it } from "vitest"
import { useUiBridgeStore } from "../../../src/react/stores/ui-bridge-store"

function resetUiBridgeStore() {
  useUiBridgeStore.setState({
    pendingContexts: {},
    draftAppends: {},
    sendRequests: {},
  })
}

describe("ui bridge store", () => {
  beforeEach(() => {
    resetUiBridgeStore()
  })

  it("keeps selected-context screenshots when adding pending context", () => {
    const imageUrl = "data:image/png;base64,AAA"

    useUiBridgeStore.getState().addPendingContext("session-1", {
      label: "HTML 选中项：按钮「提交」",
      content: "已随本条消息附加为图片。",
      imageUrl,
    })

    expect(useUiBridgeStore.getState().pendingContexts["session-1"]?.[0]).toMatchObject({
      label: "HTML 选中项：按钮「提交」",
      content: "已随本条消息附加为图片。",
      imageUrl,
    })
  })
})
