import { describe, expect, it, vi } from "vitest"

import { createSkillExtractionSession } from "../src/components/layout/session-action-requests"

describe("createSkillExtractionSession", () => {
  it("creates the skill editor as a solution instead of a retired template", async () => {
    const createSessionWithRequest = vi.fn().mockResolvedValue({ session_id: "session-1" })

    await expect(
      createSkillExtractionSession({ createSessionWithRequest }),
    ).resolves.toEqual({ session_id: "session-1" })
    expect(createSessionWithRequest).toHaveBeenCalledWith({
      intent: "技能提取",
      solution_id: "skill_editor",
    })
  })
})
