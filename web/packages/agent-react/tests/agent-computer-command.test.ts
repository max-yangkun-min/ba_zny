import { describe, expect, it } from "vitest"
import {
  classifyAgentComputerLaunchOutcome,
  isAgentComputerCommand,
  isAgentComputerToolCall,
} from "../src/lib/agent-computer-command"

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

  it("status:done 但输出里没有成功标记时判失败", () => {
    // launch.go 的 cmdLaunch 只要走到成功分支就一定会打印这行标记，不存在
    // "成功了但没打印"的路径——标记缺失就等价于没有真的成功。这里的前提是
    // result 字段本身存在（哪怕内容不含标记）；result 整个缺失是另一种情况，
    // 见下面 "unknown" 那条用例。
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { exit_code: 0 } }),
    ).toBe("failed")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: "not json" }),
    ).toBe("failed")
  })

  it("status:done 但 result 本身缺失（不是有 result 没标记）时判 unknown，不是 failed", () => {
    // 会话被整理（compaction）之后，归档的工具调用只保留 arguments/status
    // 这类摘要字段，完整 result payload 不会重新序列化进历史投影——这是已知
    // 且刻意的压缩形状，不是数据丢失异常。"没有 result 这个字段"和"result
    // 回来了、里面就是没有成功标记"是两种不同性质的证据，前者不能定性为
    // failed（Codex review 指出：早期实现两者一律判 failed，接入方拿这个
    // 结果渲染历史"电脑镜像"标签页时，压缩过的老会话会悄悄把真正启动成功过
    // 的记录判失败）。
    expect(classifyAgentComputerLaunchOutcome({ status: "done" })).toBe("unknown")
    expect(classifyAgentComputerLaunchOutcome({ status: "done", result: undefined })).toBe(
      "unknown",
    )
    expect(classifyAgentComputerLaunchOutcome({ status: "done", result: null })).toBe("unknown")
  })

  it("复合命令 `computer launch ... && computer screenshot`，launch 成功但后续命令失败时仍判成功", () => {
    // launch 自己成功时会打印一行专属文本（"已启动 "，见 launch.go），这行
    // 文本不受后半段命令成不成功影响——优先认它，不看整条命令的最终 exit_code。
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
