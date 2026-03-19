import { describe, expect, it } from "vitest"

import { convertMessages, extractPlanMarkers, stableEntryId } from "../server/message-converter.js"

describe("message-converter", () => {
  it("converts message entries and inserts planning markers", () => {
    const entries = [
      {
        id: "u1",
        type: "message",
        timestamp: "2026-03-19T10:00:00.000Z",
        message: { role: "user", content: "请帮我规划实现" },
      },
      {
        id: "p1",
        type: "custom",
        customType: "plan-mode-state",
        timestamp: "2026-03-19T10:00:01.000Z",
        data: { phase: "planning" },
      },
      {
        id: "a1",
        type: "message",
        timestamp: "2026-03-19T10:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "先检查代码结构。" }],
          reasoning: "需要先理解目录结构",
          toolCalls: [{ id: "tool-1", function: { name: "read", arguments: "{\"path\":\"README.md\"}" } }],
        },
      },
      {
        id: "p2",
        type: "custom",
        customType: "plan-mode-state",
        timestamp: "2026-03-19T10:00:03.000Z",
        data: { phase: "executing" },
      },
      {
        id: "t1",
        type: "message",
        timestamp: "2026-03-19T10:00:04.000Z",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "README.md 内容已读取" }],
        },
      },
    ]

    const converted = convertMessages([], entries)

    expect(converted).toEqual([
      expect.objectContaining({
        role: "user",
        content: "请帮我规划实现",
        entry_id: "u1",
      }),
      expect.objectContaining({
        role: "assistant",
        kind: "planning_enter",
        content: "",
        entry_id: "p1",
      }),
      expect.objectContaining({
        role: "assistant",
        content: "先检查代码结构。",
        reasoning: "需要先理解目录结构",
        tool_calls: [{ id: "tool-1", name: "read", arguments: "{\"path\":\"README.md\"}" }],
        entry_id: "a1",
      }),
      expect.objectContaining({
        role: "assistant",
        kind: "planning_exit",
        content: "",
        entry_id: "p2",
      }),
      expect.objectContaining({
        role: "tool",
        content: "README.md 内容已读取",
        entry_id: "t1",
      }),
    ])
  })

  it("extracts planning markers deterministically", () => {
    const entries = [
      {
        type: "custom",
        customType: "plan-mode-state",
        timestamp: "2026-03-19T10:00:01.000Z",
        data: { phase: "planning" },
      },
      {
        type: "message",
        id: "msg-1",
        timestamp: "2026-03-19T10:00:02.000Z",
        message: { role: "assistant", content: "..." },
      },
      {
        type: "custom",
        customType: "plan-mode-state",
        timestamp: "2026-03-19T10:00:03.000Z",
        data: { phase: "executing" },
      },
    ]

    expect(extractPlanMarkers(entries)).toEqual([
      expect.objectContaining({
        kind: "planning_enter",
        loop_name: "root",
      }),
      expect.objectContaining({
        kind: "planning_exit",
        parent_id: "msg-1",
      }),
    ])
  })

  it("stableEntryId is deterministic", () => {
    const left = stableEntryId(["assistant", 1, "2026-03-19", "hello"])
    const right = stableEntryId(["assistant", 1, "2026-03-19", "hello"])
    const other = stableEntryId(["assistant", 2, "2026-03-19", "hello"])

    expect(left).toBe(right)
    expect(left).not.toBe(other)
  })

  it("extracts reasoning and tool calls from content blocks", () => {
    const converted = convertMessages([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先分析问题" },
          { type: "text", text: "继续执行" },
          {
            type: "tool_call",
            toolCall: {
              id: "tool-2",
              name: "read_file",
              input: { path: "README.md" },
            },
          },
        ],
      },
    ])

    expect(converted).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: "继续执行",
        reasoning: "先分析问题",
        tool_calls: [
          {
            id: "tool-2",
            name: "read_file",
            arguments: "{\"path\":\"README.md\"}",
          },
        ],
      }),
    ])
  })
})
