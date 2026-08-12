/** 智能体是否在沙盒里操作内置浏览器。
 *
 * 只认「命令位置」上的 `chrome `（行首 / `;` / `&&` / `|` / 换行 / 子 shell 之后），
 * 避免 URL、路径里恰好含 chrome 的误判。
 *
 * 这个判定同时喂给两条路径：流式时决定要不要把右侧面板切过去，渲染时决定
 * 「AI 正在使用电脑」页签出不出现。两边必须用同一份规则，否则流式和历史
 * 加载会得出不同结论。
 */
const BROWSER_COMMAND_PATTERN = /(?:^|[\n;&|(]\s*)chrome\s/

export function isAgentBrowserCommand(command: string): boolean {
  return BROWSER_COMMAND_PATTERN.test(command)
}

/** `chrome shutdown` 命令位置匹配（同 BROWSER_COMMAND_PATTERN 的命令位置判定，
 * 动词限定为 shutdown）。只给"要不要把面板跳过去围观"这一个消费方用——正准备
 * 关浏览器，却因为这条关闭命令本身把面板重新拽出来、重新连上镜像流，语义
 * 上是矛盾的（也会让"关闭省资源"这个动作实际失效，镜像流一连上 viewers 就
 * 又大于零）。不影响 isAgentBrowserCommand/isAgentBrowserToolCall 本身：那是
 * 「AI 正在使用电脑」这个粘性页签的判定依据，shutdown 仍然算智能体动过浏览器，
 * 不该从这个更宽的判定里排除。 */
const BROWSER_SHUTDOWN_COMMAND_PATTERN = /(?:^|[\n;&|(]\s*)chrome\s+shutdown\b/

/** 判定这条命令是不是"纯 shutdown"——除了 chrome shutdown 之外不含别的浏览器
 * 动作。复合命令如 `chrome shutdown && chrome new http://localhost:3000` 不算：
 * 后半段还在用浏览器，不能把整条命令当纯关闭处理（不然面板该跳过去却没跳）。
 * 做法：把每一段 `chrome shutdown ...`（到下一个命令分隔符或字符串末尾）整段
 * 挖掉，再看剩下的部分还有没有命令位置上的 `chrome `。 */
export function isAgentBrowserShutdownCommand(command: string): boolean {
  if (!BROWSER_SHUTDOWN_COMMAND_PATTERN.test(command)) return false
  const withoutShutdownSegments = command.replace(
    /(?:^|[\n;&|(]\s*)chrome\s+shutdown\b[^\n;&|)]*/g,
    " ",
  )
  return !isAgentBrowserCommand(withoutShutdownSegments)
}

function extractToolCallCommand(argumentsJson: string | null | undefined): string | null {
  if (!argumentsJson) return null
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== "object" || parsed === null) return null
    const command = (parsed as { command?: unknown }).command
    return typeof command === "string" ? command : null
  } catch {
    return null
  }
}

/** 工具调用的 JSON 参数里是不是一条操作内置浏览器的命令。 */
export function isAgentBrowserToolCall(argumentsJson: string | null | undefined): boolean {
  const command = extractToolCallCommand(argumentsJson)
  return command !== null && isAgentBrowserCommand(command)
}

/** 工具调用的 JSON 参数里是不是一条"纯 shutdown"命令，见 isAgentBrowserShutdownCommand。 */
export function isAgentBrowserShutdownToolCall(argumentsJson: string | null | undefined): boolean {
  const command = extractToolCallCommand(argumentsJson)
  return command !== null && isAgentBrowserShutdownCommand(command)
}
