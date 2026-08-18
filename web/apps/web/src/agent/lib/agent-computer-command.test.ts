import { describe, expect, it } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { useChatStore } from "../stores/chat-store"
import {
  classifyAgentComputerLaunchOutcome,
  isAgentComputerCommand,
  isAgentComputerToolCall,
} from "./agent-computer-command"

describe("智能体是否启动了通用应用镜像", () => {
  it("认出命令位置上的 computer launch", () => {
    expect(isAgentComputerCommand("computer launch --exec /opt/apps/x")).toBe(true)
    expect(isAgentComputerCommand("cd /app && computer launch --exec /opt/apps/x")).toBe(true)
    expect(isAgentComputerCommand("echo hi\ncomputer launch --exec /opt/apps/x")).toBe(true)
  })

  it("不认只读子命令，避免误触发页签", () => {
    expect(isAgentComputerCommand("computer status")).toBe(false)
    expect(isAgentComputerCommand("computer screenshot -o /tmp/a.png")).toBe(false)
    expect(isAgentComputerCommand("computer click --x 1 --y 1")).toBe(false)
  })

  it("不把路径里恰好含 computer 的内容当成启动命令", () => {
    expect(isAgentComputerCommand("cat /opt/computer/README")).toBe(false)
    expect(isAgentComputerCommand("echo computer launch")).toBe(false)
  })

  it("从工具调用参数里读命令，参数缺失或不是 JSON 时判为否", () => {
    expect(isAgentComputerToolCall('{"command":"computer launch --exec /opt/apps/x"}')).toBe(true)
    expect(isAgentComputerToolCall('{"command":"computer status"}')).toBe(false)
    expect(isAgentComputerToolCall('{"path":"/tmp/computer.log"}')).toBe(false)
    expect(isAgentComputerToolCall("not json")).toBe(false)
    expect(isAgentComputerToolCall(undefined)).toBe(false)
  })

  it("会话被整理过之后，历史里仍然认得出智能体启动过应用镜像", () => {
    const sessionId = "session-compacted-computer"
    const launchTurn: TurnProjection = {
      id: "turn-1",
      sequence: 1,
      turn_id: "turn-1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-1",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"computer launch --exec /opt/apps/x"}',
          status: "done",
        },
      ],
    }
    const compactionTurn: TurnProjection = {
      id: "turn-2",
      sequence: 2,
      turn_id: "turn-2",
      loop_id: "root",
      kind: "compaction",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [],
      compaction_id: "cmp-1",
      summary_preview: "整理了前面的对话",
      archived_count: 1,
    }
    useChatStore.getState().setTurns(sessionId, [launchTurn, compactionTurn])

    const messages = useChatStore.getState().messages[sessionId] ?? []
    const usedComputer = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentComputerToolCall(toolCall.arguments)),
    )
    expect(usedComputer).toBe(true)
  })
})

describe("classifyAgentComputerLaunchOutcome（computer launch 是不是真的启动成功了）", () => {
  it("还没跑完（非终态 status）判为 pending，不该现在下结论", () => {
    expect(classifyAgentComputerLaunchOutcome({ status: "pending" })).toBe("pending")
    expect(classifyAgentComputerLaunchOutcome({ status: "awaiting_answer" })).toBe("pending")
    expect(classifyAgentComputerLaunchOutcome({})).toBe("pending")
  })

  it("status 是 error/cancelled 时直接判失败，不看 result", () => {
    expect(classifyAgentComputerLaunchOutcome({ status: "error" })).toBe("failed")
    expect(classifyAgentComputerLaunchOutcome({ status: "cancelled" })).toBe("failed")
  })

  it("status:done 且 result.exit_code 非零（可执行文件缺失/不可执行/启动后随即退出）判失败", () => {
    // 真实复现过的坑（Codex review 指出）：appmirrord 侧这几种失败——可执行
    // 文件缺失、不可执行、启动后随即退出——Bash 工具调用本身仍然是
    // status:"done"（工具的职责是"跑完这条命令"，命令自己返回非零退出码
    // 不算工具调用失败），真实的成败信息在 result.exit_code 里。
    expect(
      classifyAgentComputerLaunchOutcome({
        status: "done",
        result: { exit_code: 1 },
      }),
    ).toBe("failed")
    // result 是字符串形式的 JSON（跟 BashRenderer.tsx 处理的真实数据形状一致）。
    expect(
      classifyAgentComputerLaunchOutcome({
        status: "done",
        result: JSON.stringify({ exit_code: 127 }),
      }),
    ).toBe("failed")
  })

  it("status:done 且 result.exit_code 是 0 或缺失/不可解析时判成功", () => {
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { exit_code: 0 } }),
    ).toBe("succeeded")
    expect(classifyAgentComputerLaunchOutcome({ status: "done" })).toBe("succeeded")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: "not json" }),
    ).toBe("succeeded")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { output: "ok" } }),
    ).toBe("succeeded")
  })
})
