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
 * `isAgentComputerCommand`/`isAgentComputerToolCall` 与 `@blade-hq/agent-react`
 * 的 `lib/agent-computer-command.ts` 保持同名同签名（判定逻辑不许各写一份，
 * 见仓库 CLAUDE.md）——两边内容目前完全一致，改一处记得同步另一处。这里没有
 * 直接从 `@blade-hq/agent-react` import 而是各写一份，是因为 apps/web 目前
 * 完全没有从这个包实际消费过任何 runtime 代码（历史遗留，更大范围的既有
 * 技术债，不在这次改动里一并解决），不想让这一条判定成为 apps/web 第一次
 * 引入这个依赖的理由，贸然改变一个从没被验证过的引用路径。下面的
 * `classifyAgentComputerLaunchOutcome` 是这次新加的、只有 apps/web 这边在用——
 * SDK 侧那份文件自己的注释已经写明"目前没有对应的「电脑镜像」标签页 UI"，
 * 没有平行的面板展示/跳转逻辑需要同步这条判定，不是漏做了。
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

export type AgentComputerLaunchOutcome = "pending" | "succeeded" | "failed"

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

function extractExitCode(result: unknown): number | null {
  let parsed: unknown = result
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const exitCode = (parsed as { exit_code?: unknown }).exit_code
  return typeof exitCode === "number" ? exitCode : null
}

/** `computer launch` 这条 Bash 工具调用最终是不是真的启动成功了——不能只看
 * `isAgentComputerToolCall` 命中参数就当作成功：可执行文件缺失/不可执行、
 * 启动后随即退出这些 appmirrord 侧的失败，Bash 工具调用本身仍然会走完
 * `status: "done"`（Bash 工具的职责是"跑完这条命令"，命令自己返回非零退出码
 * 不算工具调用失败）。
 *
 * 优先看输出里有没有 `LAUNCH_SUCCESS_MARKER`（launch 自己成功时的专属打印，
 * 不受复合命令 `&&`/`||` 后半段成不成功影响，见上面注释）；标记不存在时才
 * 退回看 `result.exit_code`（跟 BashRenderer.tsx 判断 hasFailure 用的是同一
 * 个字段、同一套语义）——这个退回分支处理的是"命令本身就是单独一条
 * `computer launch ...`，没有复合结构"这种最常见的情况，exit_code 此时就是
 * launch 自己的退出码，可信。仍然有一种更刁钻的复合命令骗不过去：
 * `computer launch ... || echo failed`（launch 真的失败了，但 `||` 分支让
 * 整条命令退出码变成 0）——这种情况下标记缺失、exit_code 又读不出真实失败，
 * 会被误判成功；这是已知的残留局限，不是没考虑到，只是修起来需要真正解析
 * shell 复合命令结构、按分段对应各自的退出码，收益跟复杂度不成比例，而且
 * 这不是 agent 实际会写的常见写法（对照组：`&&` 链式确认反而是 agent 常见的
 * 用法，这个才是本次要修的真实场景）。
 *
 * "pending"：还没跑完（status 既不是终态失败也不是 done），调用方不该现在
 * 就下结论，也不该把这次调用标记成"已处理"——等下一次状态更新再重新判断。
 * 标记和 exit_code 都拿不到确定信息时，按"没有相反证据"处理，判成功——保持
 * 跟改动前"参数命中就算数"这个宽松基线一致，只堵住"明确失败还被当成功"这种
 * 真实场景，不额外收紧其它模糊情况。 */
export function classifyAgentComputerLaunchOutcome(toolCall: {
  status?: string
  result?: unknown
}): AgentComputerLaunchOutcome {
  if (toolCall.status === "error" || toolCall.status === "cancelled") return "failed"
  if (toolCall.status !== "done") return "pending"
  if (resultContainsLaunchSuccessMarker(toolCall.result)) return "succeeded"
  const exitCode = extractExitCode(toolCall.result)
  return exitCode !== null && exitCode !== 0 ? "failed" : "succeeded"
}
