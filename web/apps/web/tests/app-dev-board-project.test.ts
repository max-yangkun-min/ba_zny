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
