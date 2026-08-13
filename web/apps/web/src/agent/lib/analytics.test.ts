import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearSessionAnalyticsContext,
  getAnalyticsStatus,
  getSessionAnalyticsContext,
  resetAnalyticsForTests,
  setAnalyticsDisabled,
  setAnalyticsLoading,
  setAnalyticsClient,
  setSessionAnalyticsContext,
  trackEvent,
  trackSessionEventOnce,
} from "./analytics"

describe("product analytics", () => {
  beforeEach(() => resetAnalyticsForTests())

  it("只上传事件白名单字段并隔离 capture 异常", () => {
    const capture = vi.fn(() => {
      throw new Error("offline")
    })
    setAnalyticsClient({ capture })

    expect(() =>
      trackEvent("artifact_opened", {
        surface: "chat",
        session_id: "s1",
        assistant_entry_id: "a1",
        artifact_index: 2,
        artifact_kind: "file",
        path: "/secret/report.pdf",
        url: "https://example.com?token=secret",
      }),
    ).not.toThrow()
    expect(capture).toHaveBeenCalledWith("artifact_opened", {
      surface: "chat",
      session_id: "s1",
      assistant_entry_id: "a1",
      artifact_index: 2,
      artifact_kind: "file",
    })
  })

  it("按页面生命周期去重并补齐会话场景", () => {
    const capture = vi.fn()
    setAnalyticsClient({ capture })
    setSessionAnalyticsContext("s1", {
      surface: "software_factory",
      projectId: 42,
    })

    expect(
      trackSessionEventOnce("shown:s1:a1", "followup_suggestions_shown", "s1", {
        assistant_entry_id: "a1",
        count: 3,
      }),
    ).toBe(true)
    expect(
      trackSessionEventOnce("shown:s1:a1", "followup_suggestions_shown", "s1", {
        assistant_entry_id: "a1",
        count: 3,
      }),
    ).toBe(false)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenCalledWith("followup_suggestions_shown", {
      surface: "software_factory",
      session_id: "s1",
      project_id: 42,
      assistant_entry_id: "a1",
      count: 3,
    })
  })

  it("分析脚本晚于页面加载时刷新已脱敏的首屏事件", () => {
    const generation = setAnalyticsLoading()
    trackEvent("followup_suggestions_shown", {
      surface: "chat",
      session_id: "s1",
      assistant_entry_id: "a1",
      count: 2,
      suggestion_text: "敏感建议",
    })
    const capture = vi.fn()

    setAnalyticsClient({ capture }, generation)

    expect(capture).toHaveBeenCalledWith("followup_suggestions_shown", {
      surface: "chat",
      session_id: "s1",
      assistant_entry_id: "a1",
      count: 2,
    })
  })

  it("disabled 不缓存事件，loading 只刷新当前后端的事件", () => {
    const capture = vi.fn()
    trackEvent("message_sent", { surface: "chat", session_id: "disabled" })

    const staleGeneration = setAnalyticsLoading()
    trackEvent("message_sent", { surface: "chat", session_id: "stale" })
    const currentGeneration = setAnalyticsLoading()
    trackEvent("message_sent", { surface: "chat", session_id: "current" })

    expect(setAnalyticsClient({ capture }, staleGeneration)).toBe(false)
    expect(setAnalyticsClient({ capture }, currentGeneration)).toBe(true)
    expect(getAnalyticsStatus()).toBe("enabled")
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenCalledWith("message_sent", {
      surface: "chat",
      session_id: "current",
    })
  })

  it("切换后端停用旧 client 并清理缓存、去重键和会话上下文", () => {
    const reset = vi.fn()
    const shutdown = vi.fn()
    const capture = vi.fn()
    setAnalyticsClient({ capture, reset, shutdown })
    const registered = setSessionAnalyticsContext("s1", {
      surface: "software_factory",
      projectId: 42,
    })
    trackSessionEventOnce("shown:s1", "result_feedback_shown", "s1")

    const generation = setAnalyticsLoading()

    expect(reset).toHaveBeenCalledOnce()
    expect(shutdown).toHaveBeenCalledOnce()
    expect(getSessionAnalyticsContext("s1")).toEqual({
      surface: "software_factory",
      projectId: 42,
    })
    expect(setAnalyticsDisabled(generation)).toBe(true)
    expect(clearSessionAnalyticsContext("s1", registered)).toBe(true)
    expect(getAnalyticsStatus()).toBe("disabled")

    setAnalyticsClient({ capture })
    expect(trackSessionEventOnce("shown:s1", "result_feedback_shown", "s1")).toBe(true)
  })

  it("切换 analytics client 时保留已挂载页面的 context", () => {
    const registered = setSessionAnalyticsContext("s1", { surface: "chat" })
    const generation = setAnalyticsLoading()

    expect(getSessionAnalyticsContext("s1")).toEqual({ surface: "chat" })
    expect(setAnalyticsClient({ capture: vi.fn() }, generation)).toBe(true)
    expect(clearSessionAnalyticsContext("s1", registered)).toBe(true)
  })

  it("重叠组件卸载后恢复仍在使用的 context", () => {
    const centerContext = setSessionAnalyticsContext("s1", { surface: "chat" })
    const previewContext = setSessionAnalyticsContext("s1", {
      surface: "software_factory",
      projectId: 7,
    })

    expect(clearSessionAnalyticsContext("s1", previewContext)).toBe(true)
    expect(getSessionAnalyticsContext("s1")).toEqual({ surface: "chat" })
    expect(clearSessionAnalyticsContext("s1", centerContext)).toBe(true)
    expect(getSessionAnalyticsContext("s1")).toEqual({ surface: "unknown" })
  })
})
