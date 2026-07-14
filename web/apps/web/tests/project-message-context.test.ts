import { describe, expect, it } from "vitest"

import { prependProjectContextToMessage } from "../src/lib/project-message-context"

describe("prependProjectContextToMessage", () => {
  it("preserves project context for factory-home text messages", () => {
    expect(
      prependProjectContextToMessage(
        "增加登录功能",
        { name: "巡检工单", description: "处理巡检异常", gitea_repo: "team/inspection" },
        "42",
      ),
    ).toBe(
      "项目 ID：42\n项目名称：巡检工单\n项目描述：处理巡检异常\nGitea 仓库：team/inspection\n\n增加登录功能",
    )
  })

  it("preserves attachments when prepending project context", () => {
    const attachment = { type: "file" as const, data: "file-token", name: "spec.pdf" }
    expect(
      prependProjectContextToMessage([attachment], { name: "巡检工单", description: "" }, "42"),
    ).toEqual([
      { type: "text", text: "项目 ID：42\n项目名称：巡检工单\n项目描述：" },
      attachment,
    ])
  })
})
