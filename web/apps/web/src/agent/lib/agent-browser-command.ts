/** 智能体是否在沙盒里操作内置浏览器。
 *
 * 只认「命令位置」上的 `chrome `（行首 / `;` / `&&` / `|` / 换行 / 子 shell 之后），
 * 避免 URL、路径里恰好含 chrome 的误判。
 *
 * 这个判定同时喂给两条路径：流式时决定要不要把右侧面板切过去，渲染时决定
 * 「软件工厂正在使用电脑」页签出不出现。两边必须用同一份规则，否则流式和历史
 * 加载会得出不同结论。
 */
const BROWSER_COMMAND_PATTERN = /(?:^|[\n;&|(]\s*)chrome\s/

export function isAgentBrowserCommand(command: string): boolean {
  return BROWSER_COMMAND_PATTERN.test(command)
}

/** 工具调用的 JSON 参数里是不是一条操作内置浏览器的命令。 */
export function isAgentBrowserToolCall(argumentsJson: string | null | undefined): boolean {
  if (!argumentsJson) return false
  let command: unknown
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== "object" || parsed === null) return false
    command = (parsed as { command?: unknown }).command
  } catch {
    return false
  }
  return typeof command === "string" && isAgentBrowserCommand(command)
}
