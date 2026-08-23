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
    // "成功了但没打印"的路径——标记缺失就等价于没有真的成功。
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: { exit_code: 0 } }),
    ).toBe("failed")
    expect(classifyAgentComputerLaunchOutcome({ status: "done" })).toBe("failed")
    expect(
      classifyAgentComputerLaunchOutcome({ status: "done", result: "not json" }),
    ).toBe("failed")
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
