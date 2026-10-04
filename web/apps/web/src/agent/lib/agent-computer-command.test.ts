import { describe, expect, it } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { AgentSession } from "@blade-hq/agent-client"
import * as sdkComputer from "@blade-hq/agent-react/internal"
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
    const messages = AgentSession.fromTurns(sessionId, [launchTurn, compactionTurn]).getState().messages
    const usedComputer = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentComputerToolCall(toolCall.arguments)),
    )
    expect(usedComputer).toBe(true)

    // 只认 isAgentComputerToolCall 不够——RightPanel.tsx 真正决定标签页展不
    // 展示的判据是 isAgentComputerToolCall && outcome !== "failed" &&
    // outcome !== "pending"，压缩后的 tool_call 没有 result 字段（这条用例的
    // launchTurn 本来就没给 result），必须验证 classifyAgentComputerLaunchOutcome
    // 对它返回 "unknown" 而不是 "failed"，否则上面这条断言过了也掩盖不住
    // RightPanel.tsx 里标签页照样消失的真实 bug（Codex review 指出：早期
    // 这条用例只测了弱判据，没测完整判定，压缩后标签页消失这个真实缺陷因此
    // 一直没被测试网住）。
    const outcome = messages
      .flatMap((message) => message.tool_calls ?? [])
      .filter((toolCall) => isAgentComputerToolCall(toolCall.arguments))
      .map((toolCall) => classifyAgentComputerLaunchOutcome(toolCall))
    expect(outcome).toEqual(["unknown"])
    const shownInRightPanel = messages.some((message) =>
      message.tool_calls?.some((toolCall) => {
        if (!isAgentComputerToolCall(toolCall.arguments)) return false
        const o = classifyAgentComputerLaunchOutcome(toolCall)
        return o !== "failed" && o !== "pending"
      }),
    )
    expect(shownInRightPanel).toBe(true)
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

  it("status:done 但输出里没有成功标记时一律判失败，不再退回看 exit_code", () => {
    // launch.go 的 cmdLaunch 只要走到成功分支就一定会打印这行标记，不存在
    // "成功了但没打印"的路径——标记缺失就等价于没有真的成功，不管 exit_code
    // 读出来是什么都不该采信。以前这里退回看 exit_code 为 0/缺失/不可解析时
    // 判成功，被 `computer launch ... || echo failed` 绕过（见下面单独一条
    // 用例），深度 review 抓出来后改成不再有这个退回分支。
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { exit_code: 0 } }),
    ).toBe("failed")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: "not json" }),
    ).toBe("failed")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { output: "ok" } }),
    ).toBe("failed")
  })

  it("status:done 但 result 本身缺失（不是有 result 没标记）时判 unknown，不是 failed", () => {
    // 会话被整理（compaction）之后，归档的工具调用只保留 arguments/status
    // 这类摘要字段，完整 result payload 不会重新序列化进历史投影——这是已知
    // 且刻意的压缩形状（见下面"会话被整理过之后"用例），不是数据丢失异常。
    // "没有 result 这个字段"和"result 回来了、里面就是没有成功标记"是两种
    // 不同性质的证据：前者说明不了这次 launch 到底成没成功，不能定性为
    // failed（Codex review 指出：早期实现两者一律判 failed，历史加载出的
    // 「电脑镜像」标签页因此在压缩过的老会话里悄悄消失，即使当时确实启动
    // 成功过）。
    expect(classifyAgentComputerLaunchOutcome({ status: "done" })).toBe("unknown")
    expect(classifyAgentComputerLaunchOutcome({ status: "done", result: undefined })).toBe(
      "unknown",
    )
    expect(classifyAgentComputerLaunchOutcome({ status: "done", result: null })).toBe("unknown")
  })

  it("`computer launch ... || echo failed` 绕过 exit_code 判定的场景，现在能被正确挡住", () => {
    // 真实存在过的绕过（深度 review 抓出来的）：launch 真的失败了，但 shell
    // 的 `||` 语义让整条复合命令的最终 exit_code 变成 0（echo 本身成功退出）。
    // 旧逻辑标记缺失时退回看 exit_code，会把这次读成"succeeded"——agent 据此
    // 以为镜像已经启动，用户点开面板却看不到任何画面。现在不再有这个退回，
    // 标记缺失直接判失败，跟 exit_code 是不是被 shell 操纵过无关。
    expect(
      classifyAgentComputerLaunchOutcome({
        status: "done",
        result: JSON.stringify({
          exit_code: 0,
          output:
            "computer: 拉起目标应用失败(/opt/apps/missing/bin/foo): exec: no such file or directory\nfailed",
        }),
      }),
    ).toBe("failed")
  })

  it("复合命令 `computer launch ... && computer screenshot`，launch 成功但后续命令失败时仍判成功", () => {
    // 真实存在的坑（Codex review 指出，紧接着上一轮修复的漏网场景）：agent
    // 常见写法是 `computer launch --exec ... && computer screenshot` 确认
    // 画面——如果 launch 自己成功、但后面的 screenshot 因为别的原因失败，
    // 整条 Bash 命令的最终退出码是非零的，只看 exit_code 会把这次明明成功
    // 的 launch 误判成失败。launch 自己成功时会打印一行专属文本（"已启动 "，
    // 见 launch.go），这行文本不受后半段命令成不成功影响——优先认它。
    expect(
      classifyAgentComputerLaunchOutcome({
        status: "done",
        result: JSON.stringify({
          exit_code: 1, // 整条复合命令的最终退出码——screenshot 失败导致非零
          output: "已启动 /opt/apps/foo/bin/foo（display=:99, 1920x1080）。用 screenshot 确认画面。\ncomputer: 截图失败: ...",
        }),
      }),
    ).toBe("succeeded")
  })

  it("单独一条 `computer launch` 真的失败时（没有复合命令），仍然正确判失败", () => {
    // 标记不存在时退回看 exit_code，覆盖最常见的"单独一条 launch，没有
    // 复合结构"场景——不能因为加了标记优先，就丢了这条最基本的失败判定。
    expect(
      classifyAgentComputerLaunchOutcome({
        status: "done",
        result: JSON.stringify({
          exit_code: 1,
          output: "computer: 拉起目标应用失败(/opt/apps/missing/bin/foo): exec: no such file or directory",
        }),
      }),
    ).toBe("failed")
  })
})

it("Web computer façade shares the SDK implementation", () => {
  expect(isAgentComputerCommand).toBe(sdkComputer.isAgentComputerCommand)
  expect(isAgentComputerToolCall).toBe(sdkComputer.isAgentComputerToolCall)
  expect(classifyAgentComputerLaunchOutcome).toBe(sdkComputer.classifyAgentComputerLaunchOutcome)
})
