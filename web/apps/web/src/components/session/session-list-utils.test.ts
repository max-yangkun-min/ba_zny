import type { SessionInfo } from "@/agent"
import { describe, expect, it } from "vitest"
import {
  filterSessionsBySelectedSolution,
  getPersonalAgentRole,
  getSelectedSolutionFromSession,
  getSessionFileRoute,
  getSessionRoute,
  getSessionTitleWithoutInternalId,
  groupSessionsByTime,
  mergeActivitySessionPages,
  sortPersonalAgentSessions,
  withPersonalAgentIntentPrefix,
} from "./session-list-utils"

function session(id: string, solutionId: string): SessionInfo {
  return {
    id,
    intent: id,
    status: "created",
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    solution_id: solutionId,
    solution_ref: {
      source: "hub",
      org: solutionId.split("/")[0],
      name: solutionId.split("/")[1],
    },
  }
}

describe("selected Solution sessions", () => {
  it("filters same-name packages by the full registry coordinate", () => {
    const orgA = session("org-a-session", "org-a/foo")
    const orgB = session("org-b-session", "org-b/foo")

    expect(
      filterSessionsBySelectedSolution(
        [orgA, orgB],
        getSelectedSolutionFromSession(orgB),
      ),
    ).toEqual([orgB])
    expect(getSelectedSolutionFromSession(orgA)).toEqual({
      kind: "published",
      solutionId: "org-a/foo",
      solutionRef: { source: "hub", org: "org-a", name: "foo" },
    })
    expect(getSessionRoute(orgA)).toBe("/sol/org-a%2Ffoo/sess/org-a-session")
    expect(getSessionFileRoute(orgA, "输出/报告.md", "报告.md")).toBe(
      "/sol/org-a%2Ffoo/sess/org-a-session?file=%E8%BE%93%E5%87%BA%2F%E6%8A%A5%E5%91%8A.md&name=%E6%8A%A5%E5%91%8A.md",
    )
  })

  it("does not mix a snapshot-only session into a Hub Solution scope", () => {
    const published = session("published", "org-a/foo")
    const temporaryUpload = { ...session("temporary", "org-a/foo"), solution_ref: null }

    expect(
      filterSessionsBySelectedSolution(
        [published, temporaryUpload],
        getSelectedSolutionFromSession(published),
      ),
    ).toEqual([published])
  })

  it("keeps a snapshot-only selection tied to its source session", () => {
    const temporaryUpload = { ...session("temporary", "draft"), solution_ref: null }

    expect(getSelectedSolutionFromSession(temporaryUpload)).toEqual({
      kind: "snapshot",
      solutionId: "draft",
      snapshotSessionId: "temporary",
    })
  })
})

describe("mergeActivitySessionPages", () => {
  it("orders overlapping pages by the latest update and keeps each ID once", () => {
    const older = session("older", "org/foo")
    const recent = { ...session("recent", "org/foo"), updated_at: "2026-08-02T00:00:00Z" }
    const updated = { ...older, updated_at: "2026-08-03T00:00:00Z" }
    expect(mergeActivitySessionPages([{ items: [recent, older] }, { items: [updated, recent] }]))
      .toEqual([updated, recent])
  })
})

describe("groupSessionsByTime older-month groups", () => {
  function sessionAt(id: string, isoDate: string): SessionInfo {
    return {
      id,
      intent: id,
      status: "created",
      created_at: isoDate,
      updated_at: isoDate,
      solution_id: null,
      solution_ref: null,
    }
  }

  it("keeps older sessions accessible in month groups", () => {
    const groups = groupSessionsByTime(
      [sessionAt("a", "2020-01-15T00:00:00Z"), sessionAt("b", "2020-02-15T00:00:00Z")],
      { monthGroupOlder: true },
    )

    expect(groups.map((group) => group.label)).toEqual(["2020-02", "2020-01"])
    expect(groups.flatMap((group) => group.sessions.map((item) => item.id))).toEqual(["b", "a"])
  })

  it("keeps current sessions in the existing time groups", () => {
    const groups = groupSessionsByTime([sessionAt("today", new Date().toISOString())], {
      monthGroupOlder: true,
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe("today")
  })
})

describe("personal assistant sessions", () => {
  const PA_ID = "99655a62-7ad8-490c-b9ef-68107483b942"

  function personalAgent(id: string, role: string, title = "我的助手", updatedAt = "2026-08-01T00:00:00Z"): SessionInfo {
    return {
      id,
      intent: `personal-agent:${PA_ID} ${title}`,
      status: "created",
      created_at: updatedAt,
      updated_at: updatedAt,
      solution_id: "personal-assistant",
      initiator: "sdk",
      biz_role_id: role,
    }
  }

  it("只把 intent 里 ID 后面的标题显示出来", () => {
    expect(getSessionTitleWithoutInternalId(personalAgent("a", "main"))).toBe("我的助手")
    expect(getSessionTitleWithoutInternalId(personalAgent("a", "worker", "整理发票"))).toBe("整理发票")
  })

  it("没有标题的个人助手会话不会回退成 ID", () => {
    expect(
      getSessionTitleWithoutInternalId({ intent: `personal-agent:${PA_ID}` }),
    ).toBe("未命名对话")
    expect(
      getSessionTitleWithoutInternalId({ intent: `personal-agent:${PA_ID}  ` }),
    ).toBe("未命名对话")
  })

  it("普通会话的标题保持原样，不被改写", () => {
    expect(getSessionTitleWithoutInternalId({ intent: "季度报告" })).toBe("季度报告")
    expect(getSessionTitleWithoutInternalId({ intent: "" })).toBe("未命名对话")
  })

  it("只在个人助手 Solution 下识别 main / worker 角色", () => {
    expect(getPersonalAgentRole(personalAgent("a", "main"))).toBe("main")
    expect(getPersonalAgentRole(personalAgent("a", "worker"))).toBe("worker")
    // PA 早期会话的 initiator 是 ui，角色识别不能依赖 initiator。
    const uiSession: SessionInfo = { ...personalAgent("a", "main"), initiator: "ui" }
    expect(getPersonalAgentRole(uiSession)).toBe("main")
    expect(
      getPersonalAgentRole({ ...personalAgent("a", "main"), solution_id: "general_chat" }),
    ).toBeNull()
    expect(
      getPersonalAgentRole({ ...personalAgent("a", "main"), biz_role_id: "unknown" }),
    ).toBeNull()
    expect(
      getPersonalAgentRole({ ...personalAgent("a", "main"), intent: "季度报告" }),
    ).toBeNull()
  })

  it("主助手固定排第一，其余保持更新时间倒序", () => {
    const ordered = sortPersonalAgentSessions([
      personalAgent("worker-new", "worker", "新任务", "2026-08-03T00:00:00Z"),
      personalAgent("main", "main", "我的助手", "2026-08-01T00:00:00Z"),
      personalAgent("worker-old", "worker", "旧任务", "2026-08-02T00:00:00Z"),
    ])

    expect(ordered.map((item) => item.id)).toEqual(["main", "worker-new", "worker-old"])
  })

  it("重命名时保留 personal-agent 前缀，否则角色标签和置顶都会失效", () => {
    const renamed = withPersonalAgentIntentPrefix(personalAgent("a", "main"), "季度助手")

    expect(renamed).toBe(`personal-agent:${PA_ID} 季度助手`)
    expect(getPersonalAgentRole({ ...personalAgent("a", "main"), intent: renamed })).toBe("main")
    expect(getSessionTitleWithoutInternalId({ intent: renamed })).toBe("季度助手")
  })

  it("普通会话重命名不会凭空多出前缀", () => {
    expect(
      withPersonalAgentIntentPrefix({ intent: "季度报告", solution_id: "general_chat" }, "新季度报告"),
    ).toBe("新季度报告")
  })

  it("标题以 personal-agent: 开头的普通会话不被当成个人助手会话", () => {
    const impostor: SessionInfo = {
      id: "plain",
      intent: "personal-agent:notes Quarterly report",
      status: "created",
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-01T00:00:00Z",
      solution_id: "general_chat",
      biz_role_id: "main",
    }

    // 不是个人助手 Solution，就不识别角色，避免被 main 置顶和标签误伤。
    expect(getPersonalAgentRole(impostor)).toBeNull()
  })

  it("没有 solution_id 的数据也不能把内部 ID 露给用户", () => {
    expect(
      getSessionTitleWithoutInternalId({ intent: `personal-agent:${PA_ID} 我的助手` }),
    ).toBe("我的助手")
  })
})
