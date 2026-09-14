import { BladeApiError } from "@blade-hq/agent-client"
import { beforeEach, describe, expect, it, vi } from "vitest"

const apiFetch = vi.hoisted(() => vi.fn())

vi.mock("@/agent", () => ({ apiFetch }))

import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "../src/components/layout/app-dev-board-project"

describe("fetchAppDevBoardProject", () => {
  beforeEach(() => {
    apiFetch.mockReset()
  })

  it("uses the shared key that workspace changes invalidate", () => {
    expect(appDevBoardProjectQueryKey("session-1")).toEqual([
      "app-dev",
      "board-project",
      "session-1",
    ])
  })

  it("treats a missing project as an empty result", async () => {
    apiFetch.mockRejectedValue({ status: 404 })

    await expect(fetchAppDevBoardProject("session-1")).resolves.toBeNull()
  })

  it("probes with the read-only path so polling never writes", async () => {
    // 这个查询在调用方是轮询的。不带 probe 时服务端每次都会解析运行时
    // （沙盒要确保用户 home，daemon 要往返一次）并对齐容器的工作区。
    apiFetch.mockResolvedValue({ id: 7 })

    await fetchAppDevBoardProject("session-1")

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/agent-board/sessions/session-1/task-container?create=false&probe=true",
    )
  })

  it("accepts a 404 status carried by a response from another client bundle", async () => {
    apiFetch.mockRejectedValue({ response: { status: 404 } })

    await expect(fetchAppDevBoardProject("session-1")).resolves.toBeNull()
  })

  it("preserves unexpected API failures", async () => {
    const error = new BladeApiError(
      new Response(null, { status: 502, statusText: "Bad Gateway" }),
    )
    apiFetch.mockRejectedValue(error)

    await expect(fetchAppDevBoardProject("session-1")).rejects.toBe(error)
  })
})
