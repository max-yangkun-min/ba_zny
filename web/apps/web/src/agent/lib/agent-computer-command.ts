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
 * 与 `@blade-hq/agent-react` 的 `lib/agent-computer-command.ts` 保持同名同签名
 * （判定逻辑不许各写一份，见仓库 CLAUDE.md）——两边内容目前完全一致，改一处
 * 记得同步另一处。这里没有直接从 `@blade-hq/agent-react` import 而是各写一份，
 * 是因为 apps/web 目前完全没有从这个包实际消费过任何 runtime 代码（历史遗留，
 * 更大范围的既有技术债，不在这次改动里一并解决），不想让这一条判定成为
 * apps/web 第一次引入这个依赖的理由，贸然改变一个从没被验证过的引用路径。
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
