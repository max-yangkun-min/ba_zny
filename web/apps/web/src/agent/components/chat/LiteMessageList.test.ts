import { describe, expect, it } from "vitest"
import { parseRenderMode } from "../../../stores/render-mode-store"
import type { ChatMessage } from "../../schemas/message"
import type { PostChatFollowup } from "../../schemas/projection"
import type { ResultFeedback } from "@blade-hq/agent-client/internal"
import { buildLiteRows } from "./LiteMessageList"

function message(
  role: ChatMessage["role"],
  entryId: string,
  content: ChatMessage["content"],
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    role,
    entry_id: entryId,
    content,
    status: "completed",
    loop_name: "root",
    ...extra,
  }
}

describe("轻量消息筛选", () => {
  it("后台唤醒只生成提示卡片，不暴露内部指令或用户操作", () => {
    const rows = buildLiteRows({
      messages: [message("user", "wake", "<system-notification>task-id command log-path</system-notification>", {
        blocks: [{ type: "system_notification", content: { notification_type: "bg:wakeup" } }],
      })],
      followup: null,
    })
    expect(rows).toEqual([{ type: "background-wakeup", key: expect.any(String) }])
  })

  it("展示本轮自动注入的记忆引用", () => {
    const rows = buildLiteRows({
      messages: [
        message("user", "user-1", "继续做报告"),
        message("assistant", "assistant-final", "已按上次偏好处理", {
          memory_refs: [{ id: 7, content_preview: "用户偏好使用中文", skill_name: null }],
        }),
      ],
      followup: null,
    })
    expect(rows).toContainEqual({
      type: "memory-refs",
      key: expect.stringMatching(/^memory-refs-/),
      refs: [{ id: 7, content_preview: "用户偏好使用中文", skill_name: null }],
    })
  })

  it("旧轮次只插入已保存评分，不恢复 follow-up 内容", () => {
    const oldFeedback: ResultFeedback = {
      session_id: "s1",
      assistant_entry_id: "assistant-old",
      surface: "chat",
      project_id: null,
      helpful: false,
      reason: "incomplete",
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-12T00:01:00Z",
    }
    const rows = buildLiteRows({
      messages: [
        message("assistant", "assistant-old", "旧结果"),
        message("user", "user-new", "继续修改"),
      ],
      followup: null,
      resultFeedbackByEntry: new Map([["assistant-old", oldFeedback]]),
    })

    expect(rows).toContainEqual({
      type: "historical-feedback",
      key: "historical-feedback-assistant-old",
      feedback: oldFeedback,
    })
    expect(rows.some((row) => row.type === "followup")).toBe(false)
  })

  it("只保留用户文字、每条已完成回复以及最终成果和推荐", () => {
    const followup: PostChatFollowup = {
      assistant_entry_id: "assistant-final",
      recaption: "不应单独显示的小结",
      suggestions: ["继续完善"],
      feedback_eligible: false,
      feedback_scope: "latest_result",
      final_artifacts: [{ kind: "file", target: "report.pdf", label: "最终报告" }],
    }
    const rows = buildLiteRows({
      messages: [
        message(
          "user",
          "user-1",
          "请生成报告\n\n[附件: data.xlsx] 已上传到工作区路径: data.xlsx",
        ),
        message("assistant", "assistant-thinking", "先分析数据", {
          reasoning: "很长的思考过程",
          tool_calls: [
            {
              id: "tool-1",
              name: "Read",
              arguments: JSON.stringify({ description: "读取上传的数据" }),
              result: "内部工具结果",
              status: "done",
            },
          ],
        }),
        message("assistant", "assistant-final", "报告已经生成"),
        message("tool", "tool-result", "不应显示的工具结果"),
      ],
      followup,
    })

    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatchObject({ type: "text", role: "user", text: "请生成报告" })
    expect(rows[1]).toMatchObject({
      type: "text",
      role: "assistant",
      text: "先分析数据",
    })
    expect(rows[2]).toMatchObject({
      type: "text",
      role: "assistant",
      text: "报告已经生成",
    })
    expect(rows[3]).toEqual({
      type: "followup",
      key: "followup-assistant-final",
      followup,
    })
    const displayedText = rows
      .flatMap((row) => (row.type === "text" ? [row.text] : []))
      .join("\n")
    expect(displayedText).not.toContain("思考过程")
    expect(displayedText).not.toContain("工具结果")
    expect(displayedText).not.toContain("不应单独显示的小结")
  })

  it("轻量模式下 assistant 文本行也带上本轮 kb_search 命中的引用证据", () => {
    const kbResult = JSON.stringify({
      summary: "在《季度报告库》检索到 1 条相关内容，回答时引用请标注 [n]。",
      query: "毛利率",
      kb_ids: [1],
      hits: [
        {
          n: 1,
          kb_id: 1,
          kb_name: "季度报告库",
          title: "Q2.pdf",
          path: "Q2.pdf",
          text: "毛利率环比下降",
          page: 12,
          preview_url: "http://bos/preview?path=Q2.pdf",
        },
      ],
    })
    const rows = buildLiteRows({
      messages: [
        message("user", "user-1", "毛利率为什么下降"),
        message("assistant", "assistant-final", "据资料 [1] 说明，毛利率环比下降。", {
          tool_calls: [
            {
              id: "tool-1",
              name: "kb_search",
              arguments: JSON.stringify({ query: "毛利率" }),
              result: kbResult,
              status: "done",
            },
          ],
        }),
      ],
      followup: null,
    })

    const assistantRow = rows.find(
      (row) => row.type === "text" && row.role === "assistant",
    )
    expect(assistantRow).toMatchObject({
      citations: { 1: { n: 1, title: "Q2.pdf" } },
    })
  })

  it("没有 kb_search 命中时，assistant 文本行不带 citations 字段", () => {
    const rows = buildLiteRows({
      messages: [
        message("user", "user-1", "你好"),
        message("assistant", "assistant-final", "你好，有什么可以帮你的？"),
      ],
      followup: null,
    })

    const assistantRow = rows.find(
      (row) => row.type === "text" && row.role === "assistant",
    )
    expect(assistantRow && "citations" in assistantRow).toBe(false)
  })

  it("仅在工具运行中显示步骤，结束后自动收起", () => {
    const running = message("assistant", "assistant-tool", "", {
      status: "streaming",
      tool_calls: [
        {
          id: "tool-1",
          name: "Read",
          arguments: JSON.stringify({ description: "读取上传的数据" }),
          status: "pending",
        },
      ],
    })

    expect(buildLiteRows({ messages: [running], followup: null })).toContainEqual({
      type: "tool-description",
      key: "tool-description-tool-1",
      description: "读取上传的数据",
      running: true,
    })

    const completed = {
      ...running,
      status: "completed" as const,
      tool_calls: running.tool_calls?.map((toolCall) => ({
        ...toolCall,
        status: "done" as const,
      })),
    }
    expect(buildLiteRows({ messages: [completed], followup: null })).toEqual([])
  })

  it("忽略流式回复和思考增量，直到每条 assistant message 完成", () => {
    const rows = buildLiteRows({
      messages: [
        message("user", "user-1", "你好"),
        message("assistant", "assistant-completed", "第一条完成回复"),
        message("assistant", "assistant-streaming", "仍在逐字生成", {
          status: "streaming",
          reasoning: "正在思考很多字",
        }),
      ],
      followup: null,
    })

    expect(rows).toHaveLength(2)
    expect(rows.at(-1)).toMatchObject({
      type: "text",
      role: "assistant",
      text: "第一条完成回复",
    })
    expect(JSON.stringify(rows)).not.toContain("逐字生成")
    expect(JSON.stringify(rows)).not.toContain("正在思考")
  })

  it.each(["interrupted", "failed"] as const)("显示 %s 回复中已生成的文字", (status) => {
    const rows = buildLiteRows({
      messages: [
        message("assistant", `assistant-${status}`, "已经生成的部分回复", { status }),
      ],
      followup: null,
    })

    expect(rows).toEqual([
      {
        type: "text",
        key: `assistant-${status}`,
        role: "assistant",
        text: "已经生成的部分回复",
        entryIds: [`assistant-${status}`],
        ...(status === "failed" ? { failed: true } : {}),
      },
    ])
  })

  it("暂停等待回答时同时显示解释文字和提问", () => {
    const paused = message("assistant", "assistant-paused", "我还需要确认一个选项", {
      status: "paused",
      tool_calls: [
        {
          id: "ask-paused",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
          }),
          status: "awaiting_answer",
        },
      ],
    })

    const rows = buildLiteRows({ messages: [paused], followup: null })

    expect(rows.map((row) => row.type)).toEqual(["text", "question"])
    expect(rows[0]).toMatchObject({
      role: "assistant",
      text: "我还需要确认一个选项",
    })
  })

  it("没有回复文字时仍展示该轮的最终成果和推荐", () => {
    const followup: PostChatFollowup = {
      assistant_entry_id: "artifact-only",
      suggestions: ["打开成果"],
      feedback_eligible: false,
      feedback_scope: "latest_result",
      final_artifacts: [{ kind: "file", target: "result.xlsx", label: "最终表格" }],
    }
    const rows = buildLiteRows({
      messages: [message("assistant", "artifact-only", "")],
      followup,
    })

    expect(rows).toEqual([
      {
        type: "followup",
        key: "followup-artifact-only",
        followup,
      },
    ])
  })

  it("保留根智能体和子智能体的交互提问卡", () => {
    const rootQuestion = message("assistant", "assistant-question", "", {
      tool_calls: [
        {
          id: "ask-root",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
          }),
          status: "awaiting_answer",
        },
        {
          id: "agent-1",
          name: "Agent",
          arguments: "{}",
          status: "awaiting_answer",
        },
      ],
    })
    const childQuestion = message("assistant", "child-question", "", {
      loop_name: "child-loop",
      tool_calls: [
        {
          id: "ask-child",
          name: "ask_user_question",
          arguments: JSON.stringify({
            questions: [{ question: "请选择部署位置", options: [{ label: "本地" }] }],
          }),
          status: "awaiting_answer",
        },
      ],
    })
    const rows = buildLiteRows({
      messages: [rootQuestion, childQuestion],
      sessionMessages: [rootQuestion, childQuestion],
      agentLoops: { "child-loop": { toolCallId: "agent-1" } },
      followup: null,
    })

    expect(
      rows.filter((row) => row.type === "question").map((row) => row.toolCall.id),
    ).toEqual(["ask-root", "ask-child"])
  })

})

describe("渲染模式 query", () => {
  it("只接受明确的三种展示模式，并将旧完整模式归一为常规模式", () => {
    expect(parseRenderMode("lite")).toBe("lite")
    expect(parseRenderMode("normal")).toBe("normal")
    expect(parseRenderMode("developer")).toBe("developer")
    expect(parseRenderMode("full")).toBe("normal")
    expect(parseRenderMode("embed")).toBeNull()
    expect(parseRenderMode("lightweight")).toBeNull()
    expect(parseRenderMode(null)).toBeNull()
  })
})
