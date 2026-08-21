// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest"
import {
  RENDER_MODE_STORAGE_KEY,
  syncRenderModeFromUrl,
  useRenderModeStore,
} from "./render-mode-store"

describe("展示模式设置", () => {
  beforeEach(() => {
    localStorage.clear()
    useRenderModeStore.setState({ renderMode: "normal" })
  })

  it("切换后持久化，并可在刷新后恢复", () => {
    useRenderModeStore.getState().setRenderMode("developer")
    expect(localStorage.getItem(RENDER_MODE_STORAGE_KEY)).toBe("developer")

    useRenderModeStore.setState({ renderMode: "normal" })
    const stored = localStorage.getItem(RENDER_MODE_STORAGE_KEY)
    expect(stored).toBe("developer")
    useRenderModeStore.setState({ renderMode: stored as "developer" })
    expect(useRenderModeStore.getState().renderMode).toBe("developer")
  })

  it("URL 覆盖只影响当前页面，不改写已保存的模式", () => {
    useRenderModeStore.getState().setRenderMode("normal")

    syncRenderModeFromUrl("?render_mode=developer")
    expect(useRenderModeStore.getState().renderMode).toBe("developer")
    expect(localStorage.getItem(RENDER_MODE_STORAGE_KEY)).toBe("normal")

    syncRenderModeFromUrl("")
    expect(useRenderModeStore.getState().renderMode).toBe("normal")
  })
})
