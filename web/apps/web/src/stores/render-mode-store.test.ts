// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEVELOPER_VIEW_STORAGE_KEY,
  isSessionTrajectoryAwakened,
  resolveSessionRenderMode,
  resolveSessionViewMode,
  resolveSkillVisibilityMode,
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

  it("URL 可覆盖开发者视图，已下线的精简值按无效参数处理", () => {
    const currentMode = () => resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")
    useRenderModeStore.getState().setDeveloperView(true)
    expect(currentMode()).toBe("developer")
    expect(localStorage.getItem(DEVELOPER_VIEW_STORAGE_KEY)).toBe("true")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("normal")

    syncRenderModeFromUrl("?render_mode=normal")
    expect(currentMode()).toBe("normal")
    syncRenderModeFromUrl("?render_mode=lite")
    expect(currentMode()).toBe("developer")
    useRenderModeStore.getState().setDeveloperView(false)
    expect(currentMode()).toBe("normal")
    expect(localStorage.getItem(DEVELOPER_VIEW_STORAGE_KEY)).toBe("false")
  })

  it("切换或关闭会话轨迹不改动显示细节和独立偏好", () => {
    useRenderModeStore.getState().setDeveloperView(true)
    useRenderModeStore.getState().setShowBuiltinSkills(true)
    window.history.replaceState(null, "", "/?view=trajectory&render_mode=normal")
    syncRenderModeFromUrl()
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
    useRenderModeStore.getState().closeSessionTrajectory("s-1")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("normal")
    expect(window.location.search).toBe("?render_mode=normal")
    expect(useRenderModeStore.getState().developerView).toBe(true)
    expect(resolveSkillVisibilityMode(useRenderModeStore.getState())).toBe("developer")
    syncRenderModeFromUrl("")
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "s-1")).toBe("chat")
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")
  })

  it("启动时忽略旧的本地显示模式偏好", async () => {
    localStorage.setItem("blade-render-mode", "lite")
    vi.resetModules()
    const { useRenderModeStore: reloadedStore } = await import("./render-mode-store")
    expect(reloadedStore.getState()).toMatchObject({
      developerView: false,
      renderMode: "normal",
      urlForcesTrajectory: false,
    })
  })
})
