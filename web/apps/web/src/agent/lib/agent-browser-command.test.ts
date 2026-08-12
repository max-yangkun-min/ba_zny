import { describe, expect, it } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { useChatStore } from "../stores/chat-store"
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

  // 对话整理压的是发给 LLM 的上下文（ContextBuilder.build_llm_context_entries），
  // 不是 UI 历史：REST 历史走 get_messages → history_store.entries()，不做归档折叠。
  // 所以整理过的长会话刷新后，「AI 正在使用电脑」页签不该跟着消失。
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
    useChatStore.getState().setTurns(sessionId, [browserTurn, compactionTurn])

    const messages = useChatStore.getState().messages[sessionId] ?? []
    const usedBrowser = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentBrowserToolCall(toolCall.arguments)),
    )
    expect(usedBrowser).toBe(true)
  })

  // chrome shutdown 的意图是关闭浏览器省资源；如果它本身把面板重新拽出来、
  // 重新连上镜像流，"关闭"这个动作就自相矛盾、实际不生效——这是本来触发
  // 这次改动的 bug。isAgentBrowserShutdownCommand 只给面板跳转这一个消费方
  // 排除用，不该影响 isAgentBrowserCommand 本身（那是"AI 正在使用电脑"页签
  // 的判定依据，shutdown 仍然算智能体动过浏览器）。
  it("认出 chrome shutdown，但不影响更宽的 isAgentBrowserCommand 判定", () => {
    expect(isAgentBrowserShutdownCommand("chrome shutdown")).toBe(true)
    expect(isAgentBrowserShutdownCommand("chrome shutdown --confirm")).toBe(true)
    expect(isAgentBrowserShutdownCommand("cd /app && chrome shutdown")).toBe(true)

    expect(isAgentBrowserShutdownCommand("chrome open http://localhost:3000")).toBe(false)
    expect(isAgentBrowserShutdownCommand("chrome shutdownx")).toBe(false) // 词边界：不能误判成别的动词
    expect(isAgentBrowserShutdownCommand("echo chrome shutdown")).toBe(false) // 不在命令位置

    // shutdown 仍然是"操作浏览器"的一种，更宽的判定不受影响。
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
