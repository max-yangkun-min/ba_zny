// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest"
import {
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
    useRenderModeStore.setState({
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

  it("URL 参数 ?view=trajectory 或 ?render_mode=developer 临时唤醒轨迹视图", () => {
    syncRenderModeFromUrl("?view=trajectory")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(true)
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("developer")

    syncRenderModeFromUrl("")
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "s-1")).toBe(false)
    expect(resolveSessionRenderMode(useRenderModeStore.getState(), "s-1")).toBe("normal")

    syncRenderModeFromUrl("?render_mode=developer")
    expect(useRenderModeStore.getState().renderMode).toBe("developer")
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
})
