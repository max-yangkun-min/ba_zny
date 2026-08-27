import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import {
  getPlanUpdateDisplayState,
  isPlanUpdateTool,
  parsePlanUpdate,
  pickCurrentPlanStep,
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
          plan: [
            { step: " 完成后端 ", status: "completed" },
            { step: "接入前端", status: "in_progress" },
            { step: "验证历史", status: "pending" },
          ],
        }),
      ),
    ).toEqual({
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
      updating: false,
    })
    expect(getPlanUpdateDisplayState([])).toEqual({
      current: null,
      updating: false,
    })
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
      updating: false,
    })
  })
})

describe("pickCurrentPlanStep", () => {
  it("优先返回正在进行的步骤而不是最后一条", () => {
    expect(
      pickCurrentPlanStep([
        { step: "完成后端", status: "completed" },
        { step: "联调界面", status: "in_progress" },
        { step: "验证历史", status: "pending" },
      ]),
    ).toEqual({ step: "联调界面", status: "in_progress" })
  })

  it("没有进行中的步骤时返回第一条待办", () => {
    expect(
      pickCurrentPlanStep([
        { step: "完成后端", status: "completed" },
        { step: "联调界面", status: "pending" },
        { step: "验证历史", status: "pending" },
      ]),
    ).toEqual({ step: "联调界面", status: "pending" })
  })

  it("全部完成时返回最后一条，空清单返回 null", () => {
    expect(
      pickCurrentPlanStep([
        { step: "完成后端", status: "completed" },
        { step: "联调界面", status: "completed" },
      ]),
    ).toEqual({ step: "联调界面", status: "completed" })
    expect(pickCurrentPlanStep([])).toBeNull()
  })
})

describe("PlanUpdateBlock", () => {
  it("关闭 todo 偏好时不展示任务进度", () => {
    const html = renderToStaticMarkup(
      <CurrentPlanPanelContent
        hideTodo
        messages={[{
          role: "assistant",
          content: "",
          tool_calls: [toolCall("update_plan", {
            plan: [{ step: "隐藏的任务", status: "in_progress" }],
          })],
        }]}
      />,
    )

    expect(html).toBe("")
  })

  it("展示业务化进度和步骤状态", async () => {
    const { PlanUpdateBlock } = await import("./PlanUpdateBlock")
    const html = renderToStaticMarkup(
      <PlanUpdateBlock
        toolCall={toolCall("update_plan", {
          plan: [
            { step: "完成后端", status: "completed" },
            { step: "联调界面", status: "in_progress" },
          ],
        })}
      />,
    )

    expect(html).not.toContain("任务进度")
    expect(html).toContain("1/2")
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("联调界面")
    expect(html).not.toContain("完成后端")
    expect(html).not.toContain("border-b")
  })

  it("执行中的进行步骤转圈，停止后改为静态并标注已暂停", async () => {
    const { PlanUpdateBlock } = await import("./PlanUpdateBlock")
    const plan = toolCall("update_plan", {
      plan: [
        { step: "完成后端", status: "completed" },
        { step: "联调界面", status: "in_progress" },
      ],
    })

    const runningHtml = renderToStaticMarkup(<PlanUpdateBlock toolCall={plan} running={true} />)
    expect(runningHtml).toContain("animate-spin")
    expect(runningHtml).not.toContain("已暂停")

    const stoppedHtml = renderToStaticMarkup(<PlanUpdateBlock toolCall={plan} running={false} />)
    expect(stoppedHtml).not.toContain("animate-spin")
    expect(stoppedHtml).toContain("已暂停")
  })

  it("正在输出的更新显示转圈，上一轮遗留的未完成更新什么都不显示", () => {
    const attempt = {
      ...toolCall("update_plan", {
        plan: [{ step: "尚未生效任务", status: "in_progress" }],
      }),
      id: "attempt-pending",
      status: "pending" as const,
    }
    const leftoverMessage: ChatMessage = {
      role: "assistant",
      content: "",
      status: "interrupted",
      tool_calls: [attempt],
    }

    // running=true 模拟用户已经发起了新一轮：会话在跑，但这次更新本身早就停了。
    const html = renderToStaticMarkup(
      <CurrentPlanPanelContent messages={[leftoverMessage]} running={true} />,
    )
    expect(html).toBe("")

    const streamingHtml = renderToStaticMarkup(
      <CurrentPlanPanelContent
        messages={[{ ...leftoverMessage, status: "streaming" }]}
        running={true}
      />,
    )
    expect(streamingHtml).toContain("正在更新任务进度")
  })

  it.each(["error", "cancelled", "pending"] as const)(
    "%s 状态的更新只保留上次进度，不提示任何异常",
    (status) => {
      const successful = {
        ...toolCall("update_plan", {
          plan: [{ step: "保留的任务", status: "completed" }],
        }),
        id: "successful",
      }
      const attempt = {
        ...toolCall("update_plan", {
          plan: [{ step: "未生效任务", status: "in_progress" }],
        }),
        id: `attempt-${status}`,
        status,
      }
      const html = renderToStaticMarkup(
        <CurrentPlanPanelContent
          messages={[
            { role: "assistant", content: "", tool_calls: [successful] },
            { role: "assistant", content: "", status: "completed", tool_calls: [attempt] },
          ]}
        />,
      )

      expect(html).toContain("保留的任务")
      expect(html).not.toContain("未生效任务")
      expect(html).not.toContain("任务进度更新")
      expect(html).not.toContain("正在更新任务进度")
    },
  )

  it("没有任何成功进度时，失败的更新什么都不显示", () => {
    const rejected = {
      ...toolCall("update_plan", {
        plan: [{ step: "未生效任务", status: "in_progress" }],
      }),
      id: "rejected",
      status: "error" as const,
    }
    const html = renderToStaticMarkup(
      <CurrentPlanPanelContent
        messages={[{ role: "assistant", content: "", tool_calls: [rejected] }]}
      />,
    )

    expect(html).toBe("")
  })
})
