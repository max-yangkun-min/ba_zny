/** 智能体是否在沙盒里启动了通用应用镜像（computer launch）。
 *
 * 只认「命令位置」上的 `computer launch`（行首 / `;` / `&&` / `|` / 换行 / 子 shell
 * 之后），避免路径、参数里恰好含 computer 的误判——跟 isAgentBrowserCommand 同一个
 * 判定策略（见 agent-browser-command.ts）。
 *
 * 只认 `launch` 子命令，不认 `status`/`screenshot`/`click` 等——「电脑镜像」页签
 * 出现的判据是「agent 启动过一个目标」，不是「agent 调用过任意 computer 子命令」，
 * 避免 `computer status` 这类纯查询误触发页签出现。
 *
 * 这个判定同时喂给两条路径：流式时决定要不要把右侧面板切过去，渲染时决定
 * 「电脑镜像」页签出不出现。两边必须用同一份规则，否则流式和历史加载会得出
 * 不同结论（跟 isAgentBrowserToolCall 头注释同一个约束）。
 *
 * `isAgentComputerCommand`/`isAgentComputerToolCall`/`classifyAgentComputerLaunchOutcome`
 * 与 `@blade-hq/agent-react` 的 `lib/agent-computer-command.ts` 保持同名同签名
 * （判定逻辑不许各写一份，见仓库 CLAUDE.md）——两边内容目前完全一致，**改一处
 * 记得同步另一处**（Codex review 指出：SDK 侧一度只导出前两个弱判据，接入方
 * 只能判断"是不是一次 launch 尝试"，判断不了"是不是真的成功"，会把待定/失败
 * 的 launch 也展示出来）。这里没有直接从 `@blade-hq/agent-react` import 而是
 * 各写一份，是因为 apps/web 目前完全没有从这个包实际消费过任何 runtime 代码
 * （历史遗留，更大范围的既有技术债，不在这次改动里一并解决），不想让这一条
 * 判定成为 apps/web 第一次引入这个依赖的理由，贸然改变一个从没被验证过的
 * 引用路径。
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
// 命令的退出码是非零，但 launch 明明是成功的（Codex review 指出，"fresh
// evidence" 那条：早期版本只看整条命令的 exit_code，会把这种情况误判成
// launch 失败）。这个标记不受复合命令后半段成不成功的影响，直接对应 launch
// 自己有没有跑到成功打印那一步。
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
 * 的路径。标记缺失就等价于没有走到那条成功路径，不再退回看
 * `result.exit_code` 当兜底：早期实现里退回看 exit_code 是为了兼容"标记
 * 因为某种原因没出现在 result 里、但其实是成功的"这种假设场景，但这个假设
 * 场景在 launch.go 的实现下根本不存在——exit_code 退回唯一的真实效果，是给
 * `computer launch ... || echo failed` 这类复合命令开了口子：launch 真的
 * 失败了，`||` 分支让整条命令的最终 exit_code 变成 0，退回逻辑会把它误判成
 * "succeeded"。这不是"标签页多余"这种小事——agent 会据此认为镜像已经启动、
 * 用户点开"电脑镜像"却看不到任何画面，等同于亲口告诉用户一件没发生的事，
 * 必须堵住，不能留作已知局限。
 *
 * "pending"：还没跑完（status 既不是终态失败也不是 done），调用方不该现在
 * 就下结论，也不该把这次调用标记成"已处理"——等下一次状态更新再重新判断。
 *
 * "unknown"：`status: "done"` 但 `result` 本身缺失（不是"有 result、没有标记"，
 * 是根本没有 result 这个字段）——历史会话被整理（compaction）之后，归档的
 * 工具调用只保留 `arguments`/`status` 这类摘要字段，完整 `result` payload 不
 * 会重新序列化进历史投影，这是已知且刻意的压缩形状，不是数据丢失异常
 * （Codex review 指出）。这种情况下"没看到成功标记"不能说明"这次 launch
 * 失败了"，只能说明"证据被裁剪了"——跟"result 确实回来了、里面就是没有这行
 * 文本"是两种不同性质的证据，前者不能定性为 failed，调用方要按各自场景
 * （是当作"大概率成功过，标签页可以继续展示"还是"证据不足，保守起见按未展示
 * 处理"）自己决定怎么用，不在这个函数里替调用方选边。 */
export function classifyAgentComputerLaunchOutcome(toolCall: {
  status?: string
  result?: unknown
}): AgentComputerLaunchOutcome {
  if (toolCall.status === "error" || toolCall.status === "cancelled") return "failed"
  if (toolCall.status !== "done") return "pending"
  if (toolCall.result === undefined || toolCall.result === null) return "unknown"
  return resultContainsLaunchSuccessMarker(toolCall.result) ? "succeeded" : "failed"
}
