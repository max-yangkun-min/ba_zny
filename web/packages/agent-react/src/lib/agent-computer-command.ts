/** 智能体是否在沙盒里启动了通用应用镜像（computer launch）。
 *
 * 只认「命令位置」上的 `computer launch`（行首 / `;` / `&&` / `|` / 换行 / 子 shell
 * 之后），避免路径、参数里恰好含 computer 的误判。
 *
 * 只认 `launch` 子命令，不认 `status`/`screenshot`/`click` 等——判据是「agent 启动过
 * 一个目标」，不是「agent 调用过任意 computer 子命令」。
 *
 * 与 apps/web/src/agent/lib/agent-computer-command.ts 保持同名同签名（判定逻辑不许
 * 各写一份，见仓库 CLAUDE.md），从 src/index.ts 导出给 SDK 接入方直接用——SDK 侧
 * 目前没有对应的「电脑镜像」标签页 UI（apps/web 也没有反向消费这个包，见仓库
 * CLAUDE.md「聊天界面的能力先进 SDK」一节的既有技术债），先把判定规则放好、
 * 真正可达，接入方要自己实现这块 UI 时不用重新猜一遍规则。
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
