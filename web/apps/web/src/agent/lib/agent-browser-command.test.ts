import { describe, expect, it } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { AgentSession } from "@blade-hq/agent-client"
import {
  isAgentBrowserCommand,
  isAgentBrowserShutdownCommand,
  isAgentBrowserShutdownToolCall,
  isAgentBrowserToolCall,
} from "./agent-browser-command"

describe("智能体是否在操作内置浏览器", () => {
  it("认出命令位置上的 chrome", () => {
    expect(isAgentBrowserCommand("chrome open http://localhost:3000")).toBe(true)
    expect(isAgentBrowserCommand("cd /app && chrome screenshot")).toBe(true)
    expect(isAgentBrowserCommand("npm run build\nchrome open /")).toBe(true)
  })

  it("不把路径和网址里的 chrome 当成操作浏览器", () => {
    expect(isAgentBrowserCommand("curl https://chrome.example.com/x")).toBe(false)
    expect(isAgentBrowserCommand("cat /opt/chrome/README")).toBe(false)
    expect(isAgentBrowserCommand("echo chrome")).toBe(false)
  })

  it("从工具调用参数里读命令，参数缺失或不是 JSON 时判为否", () => {
    expect(isAgentBrowserToolCall('{"command":"chrome open /"}')).toBe(true)
    expect(isAgentBrowserToolCall('{"command":"ls -al"}')).toBe(false)
    expect(isAgentBrowserToolCall('{"path":"/tmp/chrome.log"}')).toBe(false)
    expect(isAgentBrowserToolCall("not json")).toBe(false)
    expect(isAgentBrowserToolCall(undefined)).toBe(false)
  })

  it("会话被整理过之后，历史里仍然认得出智能体开过浏览器", () => {
    const sessionId = "session-compacted-browser"
    const browserTurn: TurnProjection = {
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
          arguments: '{"command":"chrome open http://localhost:3000"}',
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
    const messages = AgentSession.fromTurns(sessionId, [browserTurn, compactionTurn]).getState().messages
    const usedBrowser = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentBrowserToolCall(toolCall.arguments)),
    )
    expect(usedBrowser).toBe(true)
  })

  it("认出 chrome shutdown，但不影响更宽的 isAgentBrowserCommand 判定", () => {
    expect(isAgentBrowserShutdownCommand("chrome shutdown")).toBe(true)
    expect(isAgentBrowserShutdownCommand("chrome shutdown --confirm")).toBe(true)
    expect(isAgentBrowserShutdownCommand("cd /app && chrome shutdown")).toBe(true)

    expect(isAgentBrowserShutdownCommand("chrome open http://localhost:3000")).toBe(false)
    expect(isAgentBrowserShutdownCommand("chrome shutdownx")).toBe(false)
    expect(isAgentBrowserShutdownCommand("echo chrome shutdown")).toBe(false)

    expect(isAgentBrowserCommand("chrome shutdown")).toBe(true)
  })

  // 复合命令：shutdown 之外还有别的浏览器动作时，不能把整条命令当"纯 shutdown"
  // 处理——不然面板本该因为后半段的浏览器动作跳过去，却被 shutdown 抑制掉了。
  it("复合命令里 shutdown 之外还有别的浏览器动作时不算纯 shutdown", () => {
    expect(isAgentBrowserShutdownCommand("chrome shutdown\nchrome tabs")).toBe(false)
    expect(
      isAgentBrowserShutdownCommand("chrome shutdown && chrome new http://localhost:3000"),
    ).toBe(false)
    expect(isAgentBrowserShutdownCommand("chrome shutdown; chrome tabs")).toBe(false)
  })

  it("从工具调用参数里识别 chrome shutdown", () => {
    expect(isAgentBrowserShutdownToolCall('{"command":"chrome shutdown"}')).toBe(true)
    expect(isAgentBrowserShutdownToolCall('{"command":"chrome shutdown --confirm"}')).toBe(true)
    expect(isAgentBrowserShutdownToolCall('{"command":"chrome open /"}')).toBe(false)
    expect(isAgentBrowserShutdownToolCall(undefined)).toBe(false)
    expect(isAgentBrowserShutdownToolCall("not json")).toBe(false)
  })
})
