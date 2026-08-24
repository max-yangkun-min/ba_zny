/** 智能体是否在沙盒里启动了通用应用镜像（computer launch）。
 *
 * 只认「命令位置」上的 `computer launch`（行首 / `;` / `&&` / `|` / 换行 / 子 shell
 * 之后），避免路径、参数里恰好含 computer 的误判。
 *
 * 只认 `launch` 子命令，不认 `status`/`screenshot`/`click` 等——判据是「agent 启动过
 * 一个目标」，不是「agent 调用过任意 computer 子命令」。
 *
 * 与 apps/web/src/agent/lib/agent-computer-command.ts 保持同名同签名（判定逻辑不许
 * 各写一份，见仓库 CLAUDE.md），从 src/index.ts 导出给 SDK 接入方直接用。
 *
 * 注意：`isAgentComputerCommand`/`isAgentComputerToolCall` 只回答"这条命令是不是
 * 一次 launch 尝试"，不回答"这次 launch 最终成不成功"——待处理/已失败的 launch
 * 也会命中这两个判定。SDK 接入方如果只用这两个函数就决定要不要展示自己的「电脑
 * 镜像」UI，会在启动失败/还没跑完时也展示出来，跟内置 Web 的实际行为不一致
 * （Codex review 指出：内置 Web 用下面的 `classifyAgentComputerLaunchOutcome`
 * 做完整判定，SDK 侧之前只导出了弱判据，等于把这道判断题的一半留给接入方自己
 * 猜）。下面把完整判定也一并导出，接入方要自己实现「电脑镜像」面板时不用重新
 * 猜一遍这条规则。
 */
const COMPUTER_LAUNCH_COMMAND_PATTERN = /(?:^|[\n;&|(]\s*)computer\s+launch(?:\s|$)/

export function isAgentComputerCommand(command: string): boolean {
  return COMPUTER_LAUNCH_COMMAND_PATTERN.test(command)
}

/** 工具调用的 JSON 参数里是不是一条 computer launch 命令。 */
export function isAgentComputerToolCall(argumentsJson: string | null | undefined): boolean {
  if (!argumentsJson) return false
  let command: unknown
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== "object" || parsed === null) return false
    command = (parsed as { command?: unknown }).command
  } catch {
    return false
  }
  return typeof command === "string" && isAgentComputerCommand(command)
}

export type AgentComputerLaunchOutcome = "pending" | "succeeded" | "failed" | "unknown"

// computer launch 自己成功时唯一打印的这行文本（见 appmirrord/cmd/computer/
// launch.go 的 cmdLaunch），不会被任何其它 computer 子命令打印。判定"launch
// 是不是真的成功了"首选看这个标记有没有出现在输出里，而不是看整条 Bash
// 命令的最终退出码——同一次 Bash 调用可能是 `computer launch ... && computer
// screenshot` 这种复合命令，launch 自己成功、后面的 screenshot 失败时，整条
// 命令的退出码是非零，但 launch 明明是成功的。这个标记不受复合命令后半段成
// 不成功的影响，直接对应 launch 自己有没有跑到成功打印那一步。
//
// 与 apps/web/src/agent/lib/agent-computer-command.ts 保持同名同签名——两边
// 内容目前完全一致，改一处记得同步另一处。
const LAUNCH_SUCCESS_MARKER = "已启动 "

function resultContainsLaunchSuccessMarker(result: unknown, depth = 0): boolean {
  if (depth > 2) return false // 防止极端嵌套结构把这段扫描拖成性能问题，正常数据不会嵌这么深
  if (typeof result === "string") {
    if (result.includes(LAUNCH_SUCCESS_MARKER)) return true
    try {
      return resultContainsLaunchSuccessMarker(JSON.parse(result), depth + 1)
    } catch {
      return false
    }
  }
  if (typeof result === "object" && result !== null) {
    for (const value of Object.values(result as Record<string, unknown>)) {
      if (typeof value === "string" && value.includes(LAUNCH_SUCCESS_MARKER)) return true
    }
  }
  return false
}

/** `computer launch` 这条 Bash 工具调用最终是不是真的启动成功了——不能只看
 * `isAgentComputerToolCall` 命中参数就当作成功：可执行文件缺失/不可执行、
 * 启动后随即退出这些 appmirrord 侧的失败，Bash 工具调用本身仍然会走完
 * `status: "done"`（Bash 工具的职责是"跑完这条命令"，命令自己返回非零退出码
 * 不算工具调用失败）。
 *
 * 唯一的判据是输出里有没有出现 `LAUNCH_SUCCESS_MARKER`——launch.go 的
 * cmdLaunch 只要走到成功分支就一定会打印这行文本，不存在"成功了但没打印"
 * 的路径。标记缺失就等价于没有走到那条成功路径，不再退回看 `result.exit_code`
 * 当兜底：那样会给 `computer launch ... || echo failed` 这类复合命令开口子，
 * 让真实失败的 launch 被误判成 succeeded。
 *
 * "pending"：还没跑完（status 既不是终态失败也不是 done），调用方不该现在
 * 就下结论，也不该把这次调用标记成"已处理"——等下一次状态更新再重新判断。
 *
 * "unknown"：`status: "done"` 但 `result` 本身缺失（不是"有 result、没有标记"，
 * 是根本没有 result 这个字段）——历史会话被整理（compaction）之后，归档的
 * 工具调用只保留 `arguments`/`status` 这类摘要字段，完整 `result` payload 不
 * 会重新序列化进历史投影，这是已知且刻意的压缩形状，不是数据丢失异常。这种
 * 情况下"没看到成功标记"不能说明"这次 launch 失败了"，只能说明"证据被裁剪
 * 了"——跟"result 确实回来了、里面就是没有这行文本"是两种不同性质的证据，
 * 前者不能定性为 failed，接入方要按自己的场景（标签页展示可以偏宽松，自动
 * 跳转/替用户做决定的场景应该偏保守）自己决定怎么用。
 *
 * 与 apps/web/src/agent/lib/agent-computer-command.ts 保持同名同签名——两边
 * 内容目前完全一致，改一处记得同步另一处。 */
export function classifyAgentComputerLaunchOutcome(toolCall: {
  status?: string
  result?: unknown
}): AgentComputerLaunchOutcome {
  if (toolCall.status === "error" || toolCall.status === "cancelled") return "failed"
  if (toolCall.status !== "done") return "pending"
  if (toolCall.result === undefined || toolCall.result === null) return "unknown"
  return resultContainsLaunchSuccessMarker(toolCall.result) ? "succeeded" : "failed"
}
