import { describe, expect, it } from "vitest"
import { projectHistory } from "../src/shared/projection/history"

/**
 * 子回路提问：暂停时历史投影按暂停数据把参数改写成带空格的 JSON（待作答形态）；
 * 作答后要和实时投影 onAskUserAnswer 一样恢复成模型原始的紧凑 JSON，否则一直在线的客户端
 * 与从历史加载的客户端看到的同一个工具调用参数不同。
 */
describe("历史投影：子回路提问作答后的参数", () => {
  it("父工具结果落在 child_pause 后，未作答时仍保持等待", () => {
    const turns = projectHistory([
      {
        id: "parent", kind: "message", loop_name: "root",
        message: { role: "assistant", tool_calls: [{ id: "fork-1", function: { name: "Agent", arguments: "{}" } }] },
      },
      {
        id: "child", kind: "message", loop_name: "agent:child",
        message: { role: "assistant", tool_calls: [{ id: "ask-1", function: { name: "AskUserQuestion", arguments: '{"questions":[{"question":"确认？"}]}' } }] },
      },
      {
        id: "pause", kind: "child_pause", loop_name: "root",
        data: {
          child_loop_name: "agent:child", child_pause_tool_call_id: "ask-1", parent_fork_tool_call_id: "fork-1",
          source_loop: { name: "agent:child", description: "检查" },
          pause_tool_data: { name: "builtin:AskUserQuestion", tool_call_id: "ask-1", arguments: { questions: [{ question: "确认？" }] } },
        },
      },
      {
        id: "parent-result", kind: "message", loop_name: "root",
        message: { role: "tool", tool_call_id: "fork-1", content: "等待回答" },
      },
    ])
    const parent = turns.find((turn) => turn.turn_id === "parent")
    const child = turns.find((turn) => turn.turn_id === "child")
    expect(parent?.tool_calls[0].status).toBe("awaiting_answer")
    expect(child?.tool_calls[0]).toMatchObject({
      tool_name: "AskUserQuestion", status: "awaiting_answer",
      arguments: '{"questions": [{"question": "确认？"}]}',
    })
  })

  it("作答后恢复模型原始的紧凑 JSON，与实时投影一致", () => {
    const compactArgs = '{"questions":[{"question":"选哪个方案？","options":[{"label":"甲"},{"label":"乙"}]}]}'
    const turns = projectHistory([
      {
        id: "p1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "fork-1", function: { name: "Agent", arguments: '{"description":"调研"}' } }],
        },
      },
      {
        id: "c1",
        kind: "message",
        loop_name: "agent:child",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "ask-1", function: { name: "AskUserQuestion", arguments: compactArgs } }],
        },
      },
      {
        id: "cp1",
        kind: "child_pause",
        loop_name: "root",
        data: {
          child_loop_name: "agent:child",
          child_pause_tool_call_id: "ask-1",
          parent_fork_tool_call_id: "fork-1",
          pause_tool_data: { name: "AskUserQuestion", arguments: JSON.parse(compactArgs) },
          source_loop: { name: "agent:child", description: "调研" },
        },
      },
      {
        id: "ans1",
        kind: "ask_user_answer",
        loop_name: "root",
        data: { tool_call_id: "ask-1", answers: { "0": { selected: [0] } } },
      },
    ] as never)

    const child = turns.find((turn) => turn.loop_id === "agent:child" && turn.role === "assistant")
    const ask = child?.tool_calls.find((call) => call.id === "ask-1")
    expect(ask?.arguments).toBe(compactArgs)
  })
})
