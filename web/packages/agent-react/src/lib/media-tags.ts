/**
 * MEDIA 行处理。后端提示词要求智能体产出文件时单独写一行 `MEDIA:<绝对路径>`
 * （见 host/src/blade_agent/host/orchestrator/prompt.py），界面必须把它折叠成文件卡片——
 * 这是内部标记，直接摆给用户看就是 bug。
 */

export const FILE_CARD_TAG = "blade-file-card"

/**
 * 模型经常给这一行加点装饰——写成列表项、加粗、包引号、末尾补句号，这些都还是同一个
 * 意思，识别不了就会把内部标记裸露给用户，所以一并放宽。
 *
 * 尾部的包裹符用反向引用要求和开头那组一模一样：没写开头装饰就一个字符都不剥，
 * 否则 `draft_`、`报表*` 这种本来就以这些字符结尾的文件名会被削掉最后一位，卡片指向
 * 一个不存在的路径。行尾标点同理只认中文标点和逗号分号——英文句点是扩展名分隔符，
 * 不能碰。
 *
 * 路径部分用 `.+?` 而不是 `\S+?`：文件名里带空格很常见（`季度 报告.xlsx`），用 `\S`
 * 会在空格处截断、导致整行匹配不上，最后把 `MEDIA:` 原样暴露给用户。行尾的 `\r?` 是给
 * CRLF 文本用的，不写会把 `\r` 算进路径。
 */
const MEDIA_LINE_RE =
  /^[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?(?<wrap>[`"'*_]*)MEDIA:[ \t]*(?<path>.+?)\k<wrap>[ \t]*[。，、；;,]?[ \t]*\r?$/gm

/** 只判断「这行是不是正在写一个 MEDIA 行」，不要求路径已经写完。 */
const MEDIA_LINE_START_RE = /^[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?[`"'*_]*MEDIA:/

/** 同时按 `/` 和 `\` 取末段：daemon 可能跑在 Windows 上，路径是反斜杠分隔的。 */
function basename(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() || path
}

/** 路径写成 `<...>` 的形式（Markdown 里包空格路径的写法）时剥掉尖括号。 */
function unwrapMediaPath(path: string): string | null {
  if (!path.startsWith("<")) return path
  const closingBracket = path.indexOf(">")
  // 流式输出里尖括号还没闭合，等后续 token 到齐再判断。
  if (closingBracket < 0) return null
  return `${path.slice(1, closingBracket)}${path.slice(closingBracket + 1)}`
}

/**
 * 能不能拿这个路径去下载。绝对路径原样交给服务端解析（它会把工作区路径映射进沙盒、
 * 并拒绝越界），所以这里只挡明显不该放过的：空路径和 `..`。
 */
export function isSafeMediaPath(path: string): boolean {
  if (!path) return false
  return !path.split(/[/\\]/).includes("..")
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function foldMediaLines(text: string): string {
  return text.replace(MEDIA_LINE_RE, (match: string, _wrap: string, rawPath: string) => {
    const path = unwrapMediaPath(rawPath)
    if (path === null) return match
    const name = basename(path)
    if (!isSafeMediaPath(path)) {
      // 路径没法用，但 MEDIA: 是内部标记，不能就这么摆给用户看——退化成文件名。
      return `\`${name}\``
    }
    return `<${FILE_CARD_TAG} data-path="${escapeAttribute(path)}" data-name="${escapeAttribute(name)}">${escapeAttribute(name)}</${FILE_CARD_TAG}>`
  })
}

/**
 * 把 MEDIA 行折叠成文件卡片标签。
 *
 * `streaming` 时最后一行要特殊对待：MEDIA_LINE_RE 用 `$` 匹配行尾，而流式过程中最后一行
 * 随时都是「行尾」，逐 token 折叠会依次闪出 `MEDIA:`、半截路径的卡片、再变成正确卡片。
 * 所以正在写的那一行整行先不渲染，等它以换行结束、或消息转为 static 之后再折叠。
 *
 * 判据只能是 `streaming`，不能是「有没有尾随换行」：AssistantTurnBlock 传进来的文本是
 * trim 过的，静态消息永远没有尾随换行，那样判断会导致 MEDIA 行永远不折叠。
 */
export function collapseMediaTags(text: string, options?: { streaming?: boolean }): string {
  if (!text.includes("MEDIA:")) return text
  if (!options?.streaming) return foldMediaLines(text)

  const newlineIndex = text.lastIndexOf("\n")
  const head = newlineIndex < 0 ? "" : text.slice(0, newlineIndex + 1)
  const lastLine = newlineIndex < 0 ? text : text.slice(newlineIndex + 1)

  if (MEDIA_LINE_START_RE.test(lastLine)) {
    return foldMediaLines(head)
  }
  return foldMediaLines(head) + lastLine
}
