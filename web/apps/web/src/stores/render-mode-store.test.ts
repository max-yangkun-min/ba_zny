// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  applyStyleDetail,
  DEVELOPER_VIEW_STORAGE_KEY,
  isSessionTrajectoryAwakened,
  resolveSessionRenderMode,
  resolveSessionViewMode,
  resolveSkillVisibilityMode,
  RENDER_MODE_STORAGE_KEY,
  SHOW_BUILTIN_SKILLS_STORAGE_KEY,
  SHOW_COMPOSER_STATS_STORAGE_KEY,
  syncRenderModeFromUrl,
  useRenderModeStore,
} from "./render-mode-store"

describe("会话轨迹按需唤醒与显示偏好", () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState(null, "", "/")
    useRenderModeStore.setState({
      developerView: false,
      legacyLite: false,
      styleDetail: "normal",
      urlRenderMode: null,
      renderMode: "normal",
      urlForcesTrajectory: false,
      awakenedTrajectoryBySession: {},
      activeViewBySession: {},
      showComposerStats: false,
      showBuiltinSkills: false,
    })
  })

  it("日常默认隐藏轨迹视图，从菜单打开后仅对当前会话唤醒并支持关闭回退", () => {
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("normal")

    useRenderModeStore.getState().openSessionTrajectory("s-1")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(true)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("trajectory")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-2")).toBe(false)

    useRenderModeStore.getState().selectSessionView("s-1", "chat")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(true)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")

    useRenderModeStore.getState().closeSessionTrajectory("s-1")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")
  })

  it("URL 的 view 唤醒轨迹，render_mode 只覆盖显示细节", () => {
    syncRenderModeFromUrl("?view=trajectory")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(true)
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")

    syncRenderModeFromUrl("")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("normal")

    syncRenderModeFromUrl("?render_mode=developer")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
  })

  it("用量统计与系统内置技能偏好持久化到 localStorage", () => {
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("normal")

    useRenderModeStore.getState().setShowComposerStats(true)
    useRenderModeStore.getState().setShowBuiltinSkills(true)

    expect(localStorage.getItem(SHOW_COMPOSER_STATS_STORAGE_KEY)).toBe("true")
    expect(localStorage.getItem(SHOW_BUILTIN_SKILLS_STORAGE_KEY)).toBe("true")
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("developer")
  })

  it("显示细节优先级为 URL、开发者视图、遗留 lite、风格默认", () => {
    const currentMode = () => resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")
    applyStyleDetail("lite")
    expect(currentMode()).toBe("lite")
    applyStyleDetail("normal")
    expect(currentMode()).toBe("normal")

    localStorage.setItem(RENDER_MODE_STORAGE_KEY, "lite")
    useRenderModeStore.setState({ legacyLite: true })
    applyStyleDetail("normal")
    expect(currentMode()).toBe("lite")
    useRenderModeStore.getState().setDeveloperView(true)
    expect(currentMode()).toBe("developer")
    expect(localStorage.getItem(DEVELOPER_VIEW_STORAGE_KEY)).toBe("true")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("normal")

    syncRenderModeFromUrl("?render_mode=normal")
    expect(currentMode()).toBe("normal")
    syncRenderModeFromUrl("?render_mode=lite")
    expect(currentMode()).toBe("lite")
    syncRenderModeFromUrl("?render_mode=unknown")
    expect(currentMode()).toBe("developer")
    useRenderModeStore.getState().setDeveloperView(false)
    expect(currentMode()).toBe("lite")
    expect(localStorage.getItem(DEVELOPER_VIEW_STORAGE_KEY)).toBe("false")

    applyStyleDetail("normal", true)
    expect(currentMode()).toBe("normal")
    expect(useRenderModeStore.getState().legacyLite).toBe(false)
    expect(localStorage.getItem(RENDER_MODE_STORAGE_KEY)).toBeNull()
  })

  it("切换或关闭会话轨迹不改动显示细节和独立偏好", () => {
    useRenderModeStore.getState().setDeveloperView(true)
    useRenderModeStore.getState().setShowBuiltinSkills(true)
    window.history.replaceState(null, "", "/?view=trajectory&render_mode=lite")
    syncRenderModeFromUrl()
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
    useRenderModeStore.getState().closeSessionTrajectory("s-1")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("lite")
    expect(window.location.search).toBe("?render_mode=lite")
    expect(useRenderModeStore.getState().developerView).toBe(true)
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("developer")
    syncRenderModeFromUrl("")
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
  })

  it("更换风格保留开发者视图和 URL 覆盖，只清遗留 lite", () => {
    localStorage.setItem(RENDER_MODE_STORAGE_KEY, "lite")
    useRenderModeStore.setState({ legacyLite: true })
    useRenderModeStore.getState().setDeveloperView(true)
    syncRenderModeFromUrl("?render_mode=normal")
    applyStyleDetail("lite", true)
    expect(useRenderModeStore.getState()).toMatchObject({
      renderMode: "normal", developerView: true, legacyLite: false, styleDetail: "lite",
    })
    expect(localStorage.getItem(RENDER_MODE_STORAGE_KEY)).toBeNull()
    localStorage.setItem(RENDER_MODE_STORAGE_KEY, "developer")
    applyStyleDetail("normal", true)
    expect(localStorage.getItem(RENDER_MODE_STORAGE_KEY)).toBe("developer")
  })

  it.each(["lite", "developer"])("启动时仅支持旧 %s 中的 lite 作为显示覆盖", async (legacyMode) => {
    localStorage.setItem(RENDER_MODE_STORAGE_KEY, legacyMode)
    vi.resetModules()
    const { useRenderModeStore: reloadedStore } = await import("./render-mode-store")
    expect(reloadedStore.getState()).toMatchObject({
      legacyLite: legacyMode === "lite",
      developerView: false,
      renderMode: legacyMode === "lite" ? "lite" : "normal",
      urlForcesTrajectory: false,
    })
  })
})
