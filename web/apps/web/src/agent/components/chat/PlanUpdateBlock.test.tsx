import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import {
  getPlanUpdateDisplayState,
  isPlanUpdateTool,
  parsePlanUpdate,
} from "./PlanUpdateBlock"
import { CurrentPlanPanelContent } from "./CurrentPlanPanel"

function toolCall(name: string, argumentsValue: unknown): ToolCallInfo {
  return {
    id: `call-${name}`,
    name,
    arguments: JSON.stringify(argumentsValue),
    status: "done",
  }
}

describe("parsePlanUpdate", () => {
  it("解析完整任务清单并清理文本", () => {
    expect(
      parsePlanUpdate(
        JSON.stringify({
          explanation: "  调整执行顺序  ",
          plan: [
            { step: " 完成后端 ", status: "completed" },
            { step: "接入前端", status: "in_progress" },
            { step: "验证历史", status: "pending" },
          ],
        }),
      ),
    ).toEqual({
      explanation: "调整执行顺序",
      plan: [
        { step: "完成后端", status: "completed" },
        { step: "接入前端", status: "in_progress" },
        { step: "验证历史", status: "pending" },
      ],
    })
  })

  it("拒绝不完整参数和未知状态", () => {
    expect(parsePlanUpdate("{")).toBeNull()
    expect(parsePlanUpdate(JSON.stringify({ plan: "[]" }))).toBeNull()
    expect(
      parsePlanUpdate(JSON.stringify({ plan: [{ step: "执行", status: "running" }] })),
    ).toBeNull()
    expect(
      parsePlanUpdate(JSON.stringify({ plan: [{ step: "", status: "pending" }] })),
    ).toBeNull()
    expect(
      parsePlanUpdate(
        JSON.stringify({
          plan: [
            { step: "步骤一", status: "in_progress" },
            { step: "步骤二", status: "in_progress" },
          ],
        }),
      ),
    ).toBeNull()
  })
})

describe("update plan tool selection", () => {
  it("识别命名空间和 snake_case 工具名", () => {
    expect(isPlanUpdateTool(toolCall("update_plan", { plan: [] }))).toBe(true)
    expect(isPlanUpdateTool(toolCall("builtin:update_plan", { plan: [] }))).toBe(true)
    expect(isPlanUpdateTool(toolCall("update_plan_status", { updates: [] }))).toBe(false)
  })

  it("只提取当前会话里 root 智能体最后一次清单更新", () => {
    const firstUpdate = toolCall("update_plan", {
      plan: [{ step: "完成后端", status: "in_progress" }],
    })
    const latestUpdate = {
      ...toolCall("update_plan", {
        plan: [{ step: "完成后端", status: "completed" }],
      }),
      id: "latest-update",
    }
    const messages: ChatMessage[] = [
      { role: "assistant", content: "开始执行", tool_calls: [firstUpdate] },
      { role: "assistant", content: "继续", tool_calls: [toolCall("Bash", {})] },
      {
        role: "assistant",
        content: "子智能体进度",
        loop_name: "child-1",
        tool_calls: [
          { ...toolCall("update_plan", { plan: [] }), id: "child-update" },
        ],
      },
      { role: "assistant", content: "后端完成", tool_calls: [latestUpdate] },
    ]

    expect(getPlanUpdateDisplayState(messages)).toEqual({
      current: latestUpdate,
      latestAttempt: latestUpdate,
    })
    expect(getPlanUpdateDisplayState([])).toEqual({ current: null, latestAttempt: null })
  })

  it("失败或损坏的更新不替换最后一次成功快照", () => {
    const successful = {
      ...toolCall("update_plan", {
        plan: [{ step: "完成后端", status: "completed" }],
      }),
      id: "successful",
    }
    const rejected = {
      ...toolCall("update_plan", {
        plan: [{ step: "接入前端", status: "in_progress" }],
      }),
      id: "rejected",
      status: "error" as const,
    }
    const malformed = {
      ...toolCall("update_plan", { plan: "invalid" }),
      id: "malformed",
    }
    const messages: ChatMessage[] = [
      { role: "assistant", content: "", tool_calls: [successful] },
      { role: "assistant", content: "", tool_calls: [rejected] },
      { role: "assistant", content: "", tool_calls: [malformed] },
    ]

    expect(getPlanUpdateDisplayState(messages)).toEqual({
      current: successful,
      latestAttempt: malformed,
    })
  })
})

describe("PlanUpdateBlock", () => {
  it("展示业务化进度、说明和步骤状态", async () => {
    const { PlanUpdateBlock } = await import("./PlanUpdateBlock")
    const html = renderToStaticMarkup(
      <PlanUpdateBlock
        toolCall={toolCall("update_plan", {
          explanation: "开始前端联调",
          plan: [
            { step: "完成后端", status: "completed" },
            { step: "联调界面", status: "in_progress" },
          ],
        })}
      />,
    )

    expect(html).toContain("任务进度")
    expect(html).toContain("1/2")
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain("开始前端联调")
    expect(html).toContain("完成后端")
    expect(html).toContain("联调界面")
  })

  it("将失败尝试和仍然有效的成功进度分开展示", () => {
    const successful = {
      ...toolCall("update_plan", {
        plan: [{ step: "保留的任务", status: "completed" }],
      }),
      id: "successful",
    }
    const rejected = {
      ...toolCall("update_plan", {
        plan: [{ step: "未生效任务", status: "in_progress" }],
      }),
      id: "rejected",
      status: "error" as const,
    }
    const html = renderToStaticMarkup(
      <CurrentPlanPanelContent
        messages={[
          { role: "assistant", content: "", tool_calls: [successful] },
          { role: "assistant", content: "", tool_calls: [rejected] },
        ]}
      />,
    )

    expect(html).toContain("任务进度更新失败，已保留上次进度")
    expect(html).toContain("保留的任务")
    expect(html).not.toContain("未生效任务")
  })

  it.each([
    ["pending", "正在更新任务进度…"],
    ["cancelled", "任务进度更新已取消，已保留上次进度"],
  ] as const)("%s 尝试不覆盖权威进度", (status, expectedNotice) => {
    const successful = {
      ...toolCall("update_plan", {
        plan: [{ step: "当前权威任务", status: "completed" }],
      }),
      id: "successful",
    }
    const attempt = {
      ...toolCall("update_plan", {
        plan: [{ step: "尚未生效任务", status: "in_progress" }],
      }),
      id: `attempt-${status}`,
      status,
    }
    const html = renderToStaticMarkup(
      <CurrentPlanPanelContent
        messages={[
          { role: "assistant", content: "", tool_calls: [successful] },
          { role: "assistant", content: "", tool_calls: [attempt] },
        ]}
      />,
    )

    expect(html).toContain(expectedNotice)
    expect(html).toContain("当前权威任务")
    expect(html).not.toContain("尚未生效任务")
  })
})
