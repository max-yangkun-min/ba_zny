import { beforeEach, describe, expect, it } from "vitest"
import type { TurnProjection } from "../../../src/react/stores/../schemas/projection"
import { useChatStore } from "../../../src/react/stores/./chat-store"

describe("chat store agent loop status", () => {
  beforeEach(() => {
    useChatStore.setState({
      turns: {},
      messages: {},
      askAnswers: {},
      isStreaming: {},
      agentLoops: {},
      activeCompactions: {},
    })
  })

  it("keeps child loop running while its latest message is still streaming", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [],
        tool_calls: [
          {
            id: "fork-1",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"检查订单"}',
            status: "pending",
          },
        ],
      },
      {
        id: "child-turn-1",
        sequence: 2,
        turn_id: "child-turn-1",
        loop_id: "agent:child",
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "正在核对订单信息" }],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:child"]?.status).toBe("running")
  })

  it("binds parallel child loops to their parent tool calls by explicit id", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "streaming",
        blocks: [],
        tool_calls: [
          {
            id: "fork-frontend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"前端"}',
            status: "pending",
          },
          {
            id: "fork-backend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"后端"}',
            status: "pending",
          },
        ],
      },
      {
        id: "backend-start",
        sequence: 2,
        turn_id: "backend-start",
        loop_id: "agent:backend",
        role: "system",
        status: "completed",
        blocks: [
          {
            type: "system_notification",
            content: {
              notification_type: "agent:start",
              status: "running",
              title: "Agent: 后端",
              metadata: { parent_fork_tool_call_id: "fork-backend" },
            },
          },
        ],
        tool_calls: [],
      },
      {
        id: "frontend-start",
        sequence: 3,
        turn_id: "frontend-start",
        loop_id: "agent:frontend",
        role: "system",
        status: "completed",
        blocks: [
          {
            type: "system_notification",
            content: {
              notification_type: "agent:start",
              status: "running",
              title: "Agent: 前端",
              metadata: { parent_fork_tool_call_id: "fork-frontend" },
            },
          },
        ],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:frontend"]?.toolCallId).toBe(
      "fork-frontend",
    )
    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:backend"]?.toolCallId).toBe(
      "fork-backend",
    )
  })

  it("does not reuse an explicitly matched Agent call for fallback child loops", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "streaming",
        blocks: [],
        tool_calls: [
          {
            id: "fork-frontend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"前端"}',
            status: "pending",
          },
          {
            id: "fork-backend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"后端"}',
            status: "pending",
          },
        ],
      },
      {
        id: "frontend-end",
        sequence: 2,
        turn_id: "frontend-end",
        loop_id: "agent:frontend",
        role: "system",
        status: "completed",
        blocks: [
          {
            type: "system_notification",
            content: {
              notification_type: "agent:end",
              status: "done",
              title: "Agent: 前端",
              metadata: { parent_fork_tool_call_id: "fork-frontend" },
            },
          },
        ],
        tool_calls: [],
      },
      {
        id: "backend-message",
        sequence: 3,
        turn_id: "backend-message",
        loop_id: "agent:backend",
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "正在开发后端" }],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:frontend"]?.toolCallId).toBe(
      "fork-frontend",
    )
    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:backend"]?.toolCallId).toBe(
      "fork-backend",
    )
  })

  it("does not let fallback consume another child loop explicit Agent call", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "streaming",
        blocks: [],
        tool_calls: [
          {
            id: "fork-frontend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"前端"}',
            status: "pending",
          },
          {
            id: "fork-backend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"后端"}',
            status: "pending",
          },
        ],
      },
      {
        id: "backend-message",
        sequence: 2,
        turn_id: "backend-message",
        loop_id: "agent:backend",
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "正在开发后端" }],
        tool_calls: [],
      },
      {
        id: "frontend-start",
        sequence: 3,
        turn_id: "frontend-start",
        loop_id: "agent:frontend",
        role: "system",
        status: "completed",
        blocks: [
          {
            type: "system_notification",
            content: {
              notification_type: "agent:start",
              status: "running",
              title: "Agent: 前端",
              metadata: { parent_fork_tool_call_id: "fork-frontend" },
            },
          },
        ],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:frontend"]?.toolCallId).toBe(
      "fork-frontend",
    )
    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:backend"]?.toolCallId).toBe(
      "fork-backend",
    )
  })

  it("keeps child loop running when only the Agent start notification has arrived", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "streaming",
        blocks: [],
        tool_calls: [
          {
            id: "fork-frontend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"前端"}',
            status: "pending",
          },
        ],
      },
      {
        id: "frontend-start",
        sequence: 2,
        turn_id: "frontend-start",
        loop_id: "agent:frontend",
        role: "system",
        status: "completed",
        blocks: [
          {
            type: "system_notification",
            content: {
              notification_type: "agent:start",
              status: "running",
              title: "Agent: 前端",
              metadata: { parent_fork_tool_call_id: "fork-frontend" },
            },
          },
        ],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:frontend"]?.status).toBe(
      "running",
    )
  })

  it("binds history child loops by persisted parent fork id", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [],
        tool_calls: [
          {
            id: "fork-frontend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"前端"}',
            status: "done",
          },
          {
            id: "fork-backend",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"后端"}',
            status: "done",
          },
        ],
      },
      {
        id: "backend-message",
        sequence: 2,
        turn_id: "backend-message",
        loop_id: "agent:backend",
        role: "assistant",
        status: "completed",
        blocks: [{ type: "text", content: "后端完成" }],
        tool_calls: [],
        parent_fork_tool_call_id: "fork-backend",
      },
      {
        id: "frontend-message",
        sequence: 3,
        turn_id: "frontend-message",
        loop_id: "agent:frontend",
        role: "assistant",
        status: "completed",
        blocks: [{ type: "text", content: "前端完成" }],
        tool_calls: [],
        parent_fork_tool_call_id: "fork-frontend",
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:frontend"]?.toolCallId).toBe(
      "fork-frontend",
    )
    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:backend"]?.toolCallId).toBe(
      "fork-backend",
    )
  })

  it("renders turns by latest sequence instead of insertion order", () => {
    const assistantTurn: TurnProjection = {
      id: "assistant-turn",
      sequence: 1,
      turn_id: "assistant-turn",
      loop_id: "root",
      role: "assistant",
      status: "streaming",
      blocks: [],
      tool_calls: [],
    }
    const compactionTurn: TurnProjection = {
      id: "compaction:cmp-1",
      sequence: 2,
      turn_id: "compaction:cmp-1",
      loop_id: "root",
      kind: "compaction",
      role: "system",
      status: "completed",
      blocks: [],
      tool_calls: [],
      compaction_id: "cmp-1",
      summary_preview: "对话已整理",
    }
    useChatStore.getState().setTurns("session-1", [assistantTurn, compactionTurn])

    useChatStore.getState().upsertTurn("session-1", {
      ...assistantTurn,
      sequence: 3,
      status: "completed",
      blocks: [{ type: "text", content: "最终回答" }],
    })

    expect(useChatStore.getState().messages["session-1"].map((message) => message.content)).toEqual([
      "对话已整理",
      "最终回答",
    ])
  })

  it("does not render ask user answer markers as duplicate user messages", () => {
    const answer = "关于需要确认的问题，用户的回答如下：\n- 订单编号是什么？ -> A-001"
    const turns: TurnProjection[] = [
      {
        id: "answer-marker",
        sequence: 1,
        turn_id: "answer-marker",
        loop_id: "root",
        role: "user",
        status: "completed",
        blocks: [
          {
            type: "ask_user_answer",
            content: {
              tool_call_id: "ask-1",
              selections: { "0": [0] },
              custom: {},
              answer,
            },
            tool_call_id: "ask-1",
          },
        ],
        tool_calls: [],
      },
      {
        id: "user-message",
        sequence: 2,
        turn_id: "user-message",
        loop_id: "root",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: answer }],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().messages["session-1"].map((message) => message.content)).toEqual([
      answer,
    ])
  })

  it("renders standalone ask user answer markers from child fork history", () => {
    const answer = "MCP 服务器数据"
    const turns: TurnProjection[] = [
      {
        id: "child-answer-marker",
        sequence: 1,
        turn_id: "child-answer-marker",
        loop_id: "child-agent",
        role: "user",
        status: "completed",
        blocks: [
          {
            type: "ask_user_answer",
            content: {
              tool_call_id: "ask-child",
              selections: {},
              custom: {},
              answer,
            },
            tool_call_id: "ask-child",
          },
        ],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().messages["session-1"].map((message) => message.content)).toEqual([
      answer,
    ])
  })
})
