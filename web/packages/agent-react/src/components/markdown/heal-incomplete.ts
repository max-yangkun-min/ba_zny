/**
 * 未闭合行内标记的降级处理：只处理"尾部文本"（增量解析里真正在增长、
 * 还没冻结的那一段），在喂给 `mdast-util-from-markdown` 之前，给还没找到
 * 闭合符的自配对标记（`**`/`__`/`~~`/`*`/`_`/反引号 run）**在末尾补上
 * 对应的闭合符**，让解析器把它当成一个已经完整闭合的行内节点——内容照常
 * 实时展示，不会比"到达"晚；标签从一开始就是最终形态（比如 `<strong>`），
 * 不是"先展示成字面量、闭合符真正到达后再跳变"，也不会有"先转义成星号、
 * 等确定了再消失变粗体"这种结构性跳变。
 *
 * 补的闭合符是不是"真的"（后续到达的内容里有没有真正的闭合符）这件事，
 * 用返回的 `pendingFromOffset` 标出来——渲染层（`incremental.ts` 的
 * `markPendingNodes`）拿这个位置给对应节点打一个"待确认"标记，只影响
 * 视觉样式（比如降低透明度），不影响标签结构；等真正的闭合符到达，这个
 * 区间自然不再需要补，样式标记也就自然消失，DOM 节点全程没有被替换过，
 * 满足"已经展示的内容不能再变"这条硬要求——参考 streaming-markdown
 * （github.com/copse-dev/streaming-markdown）的架构笔记，同样是"内容
 * 照常显示、只暂缓样式确认"这个思路，不是"猜测式乐观应用格式"（那样一旦
 * 后续内容证明猜错了，已经展示的格式还要回退，同样违反这条要求）。
 *
 * `[`/`![` 不参与这个"补闭合符"机制——它们跟 `]` 配对，光有 `[`/`![`
 * 没有对应的 `(url)` 时 mdast 本来就不会生成真正的链接/图片节点，不存在
 * "提前渲染成可点击元素"的风险，继续用更简单的"截断，等确定了再展示"
 * 处理（找不到 `]` 就把它和后面的内容一起从这一帧的展示里去掉）。
 *
 * 围栏代码块未闭合的场景不需要这里处理——CommonMark 语法本身就把"没遇到
 * 收尾 ``` 的围栏代码块"当作一直开到文档末尾的合法代码块，
 * mdast-util-from-markdown 天然支持。已经闭合的代码区间（围栏代码块/行内
 * 代码）原样跳过，不做任何标记扫描，避免把补的闭合符插进代码字面内容。
 *
 * `*`/`_` 的匹配不是简单的"逐个 token 入栈、字符串完全相等才出栈"——
 * CommonMark 把连续的 `*`/`_` 当作一个整体的"定界符游程"，能不能作为
 * 开/闭标记取决于两侧字符的 flanking 关系（是否紧邻空白/标点），`***`
 * 这种组合游程在闭合时可能要拆开跟栈里两个不同长度的开标记分别匹配，
 * 单纯比较字符串是否相等（比如闭合的 `**` 对不上栈顶的 `*`）会把已经
 * 合法闭合的组合强调符号误判成还没闭合，继续补出多余的星号；`2 * 3`
 * 这种两侧都是空格的单个 `*`，因为不满足 flanking 条件，本来就不能作为
 * 开/闭标记，也需要在压栈前判断，不能只看它是不是紧邻字母数字（那只是
 * `_` 的"词内限制"，不是 flanking 本身）。见 `delimiterCapability` 和
 * CommonMark 规范 6.2 节（emphasis and strong emphasis）；中文标点场景
 * 额外复用 `micromark-extension-cjk-friendly-util` 的字符分类，跟
 * `parse.ts` 的最终解析结果保持一致，见 `delimiterCapability` 的注释。
 */
import {
  classifyCharacter,
  isCjk,
  isCjkOrIvs,
  isNonCjkPunctuation,
  isSpaceOrPunctuation,
  isUnicodeWhitespace,
} from "micromark-extension-cjk-friendly-util"
export interface HealResult {
  text: string
  /** 从原始（未补闭合符的）文本里的这个字符偏移开始，往后的内容都落在
   * "补的闭合符"影响范围内——`null` 表示这一轮没有需要补的地方。 */
  pendingFromOffset: number | null
}

export function healIncompleteMarkdown(text: string): HealResult {
  const protectedRanges = findProtectedRanges(text)
  const { openStack, truncateAt } = scanMarkers(text, protectedRanges)

  let healedText = truncateAt === null ? text : text.slice(0, truncateAt)
  // 栈里剩下的都是扫描到文本末尾时还没等到闭合符的——按后开先闭的顺序
  // （跟括号匹配一样）在末尾补上对应的闭合符。
  for (let i = openStack.length - 1; i >= 0; i -= 1) {
    healedText += openMarkerText(openStack[i])
  }

  const pendingFromOffset =
    openStack.length > 0 ? openStack[0].start : truncateAt !== null ? truncateAt : null
  return { text: healedText, pendingFromOffset }
}

const DELIMITER_RE = /(\*+|_+|~~|`+|!?\[|\])/g

/** 通用（非定界符游程）标记——`~~`/反引号 run 这类只需要"字符串完全相等
 * 才出栈"的简单配对，没有 flanking/多倍关系这些规则。 */
interface LiteralMarker {
  kind: "literal"
  marker: string
  start: number
}

/** `*`/`_` 定界符游程——`length` 是"扫描结束时这个游程还剩多少字符没有
 * 被消耗掉"（一个长度为 3 的游程可能被后面某个闭合游程消耗掉 1 个，
 * 剩下 2 个继续留在栈里）。`canOpen`/`canClose` 是这个游程本身（按它
 * 出现时两侧的 flanking 关系算出来的）的能力，贯穿它被部分消耗的整个
 * 生命周期不变。 */
interface RunMarker {
  kind: "run"
  char: "*" | "_"
  length: number
  start: number
  canOpen: boolean
  canClose: boolean
}

type OpenMarker = LiteralMarker | RunMarker

function openMarkerText(entry: OpenMarker): string {
  return entry.kind === "literal" ? entry.marker : entry.char.repeat(entry.length)
}

/**
 * 从左到右扫描一遍，返回两样东西：
 * - `openStack`：扫描结束时仍然"开着"、需要在末尾补闭合符的自配对标记
 *   （`**`/`__`/`~~`/`*`/`_`/反引号 run），按打开的先后顺序排列。
 * - `truncateAt`：第一个找不到 `]` 的 `[`/`![` 的起始位置（这类不参与
 *   补闭合符，直接从这里截断），没有就是 `null`。
 */
function scanMarkers(
  text: string,
  protectedRanges: Array<[number, number]>,
): { openStack: OpenMarker[]; truncateAt: number | null } {
  const openStack: OpenMarker[] = []
  let truncateAt: number | null = null
  let cursor = 0
  // `[`/`![` 不是自配对标记，不进 openStack（它们不参与"补闭合符"机制），
  // 用这个函数内的局部变量单独追踪"当前有没有还没配对的方括号"。
  let bracketOpen: number | null = null

  while (cursor < text.length && truncateAt === null) {
    const range = protectedRanges.find((candidate) => candidate[0] <= cursor && cursor < candidate[1])
    if (range) {
      cursor = range[1]
      continue
    }
    const nextRangeStart = protectedRanges.find((candidate) => candidate[0] >= cursor)?.[0]
    const segmentEnd = nextRangeStart ?? text.length
    const segment = text.slice(cursor, segmentEnd)

    DELIMITER_RE.lastIndex = 0
    for (let match = DELIMITER_RE.exec(segment); match !== null; match = DELIMITER_RE.exec(segment)) {
      const marker = match[0]
      const absoluteStart = cursor + match.index

      // 反斜杠转义让紧跟着的这一个标点变成字面量，不再是潜在的语法起止符——
      // 对所有标记类型（自配对的强调符号，也包括 `[`/`![`/`]`）一视同仁，
      // 放在最前面统一拦掉，不要等到具体某种标记的分支里才想起来处理，
      // 不然对 `\[也不是链接\]` 这种转义括号一样会误判。
      if (isEscaped(text, absoluteStart)) continue

      if (marker === "]") {
        // 配对最近一个还开着的 `[`/`![`（这两种不进 openStack，只用这个
        // 局部变量单独追踪，见下面 bracketOpen）。
        if (bracketOpen !== null) {
          const openStart = bracketOpen
          bracketOpen = null
          // `]` 后面紧跟 `(` 是行内链接/图片语法的开始——中间的 URL 没写完
          // （没有匹配的 `)`）之前，GFM autolink-literal 扩展会把这段裸
          // URL 文字自己当成一个独立链接提前渲染出来，等 `)` 真正到达、
          // `[text](url)` 被解析成一个完整的行内链接节点时，这个提前展示
          // 的自动链接会被整个替换掉——同样是一次"已展示内容又变了"的
          // 跳变。所以整个 `[...](` 到当前位置都视为还没确定，一起截断，
          // 不进入这一帧的展示，等 `)` 到达再一起显示。
          const afterBracket = absoluteStart + marker.length
          if (text[afterBracket] === "(") {
            const closingParen = findNextOccurrence(text, ")", afterBracket + 1, protectedRanges)
            if (closingParen === null) {
              truncateAt = openStart
              break
            }
          }
        }
        continue
      }
      if (marker === "[" || marker === "![") {
        if (bracketOpen !== null) continue // 已经有一个更早的方括号还没闭合，忽略嵌套的情况
        const closingBracket = findNextOccurrence(text, "]", absoluteStart + marker.length, protectedRanges)
        if (closingBracket === null) {
          truncateAt = absoluteStart
          break
        }
        bracketOpen = absoluteStart
        continue
      }

      if (marker[0] === "*" || marker[0] === "_") {
        if (isListOrThematicBreakMarker(text, absoluteStart, marker)) continue
        handleDelimiterRun(openStack, text, absoluteStart, marker as string, marker[0] as "*" | "_")
        continue
      }

      // 剩下的只有 `~~` 和未闭合的反引号 run（已闭合的都在 protectedRanges
      // 里被跳过了）——这两种没有 flanking/多倍关系，继续用简单的"跟栈顶
      // 字符串完全相等就出栈，否则入栈"。
      const stackTop = openStack[openStack.length - 1]
      if (stackTop && stackTop.kind === "literal" && stackTop.marker === marker) {
        openStack.pop()
        continue
      }
      openStack.push({ kind: "literal", marker, start: absoluteStart })
    }
    cursor = segmentEnd
  }

  return { openStack, truncateAt }
}

/** 处理一个 `*`/`_` 定界符游程：能闭合就先尝试往栈里找一个匹配的开标记
 * 消耗掉（可能只消耗游程的一部分），消耗不完且自己还能开的剩余部分再
 * 入栈。对齐 CommonMark 6.2 节"look for link or image"式的定界符匹配
 * 算法，但只需要算出"扫描结束时还剩多少没被消耗"，不需要真的产出
 * emphasis/strong 节点——最终是否真的是强调符号交给 mdast-util-from-markdown
 * 在补完闭合符之后重新解析判断，这里只负责补对数量。 */
function handleDelimiterRun(
  openStack: OpenMarker[],
  text: string,
  absoluteStart: number,
  marker: string,
  char: "*" | "_",
): void {
  const { canOpen, canClose } = delimiterCapability(text, absoluteStart, marker.length, char)
  let remaining = marker.length

  if (canClose) {
    for (let i = openStack.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const opener = openStack[i]
      if (opener.kind !== "run" || opener.char !== char) continue
      // CommonMark 的"倍数为 3"规则：如果开/闭标记里有一个同时能开又能
      // 闭，且两边（各自完整游程的原始长度）长度之和是 3 的倍数、又不是
      // 两边都各自是 3 的倍数，这一对不能匹配——这正是 `***text***` 需要
      // 正确处理、`**a*` 这类不对称组合不会被错误配对的关键规则。这里用
      // 的是"当前剩余长度"而不是最初的原始长度做近似（游程一旦被部分
      // 消耗过，原始长度信息不再保留），对绝大多数实际输入（游程很少被
      // 拆开消耗超过一次）跟规范定义等价。
      const bothCanOpenAndClose = (opener.canOpen && opener.canClose) || (canOpen && canClose)
      const sumIsMultipleOfThree = (opener.length + remaining) % 3 === 0
      const bothIndividuallyMultipleOfThree = opener.length % 3 === 0 && remaining % 3 === 0
      if (bothCanOpenAndClose && sumIsMultipleOfThree && !bothIndividuallyMultipleOfThree) continue

      const consumed = Math.min(opener.length, remaining)
      opener.length -= consumed
      remaining -= consumed
      if (opener.length === 0) openStack.splice(i, 1)
    }
  }

  if (remaining > 0 && canOpen) {
    openStack.push({
      kind: "run",
      char,
      length: remaining,
      start: absoluteStart + (marker.length - remaining),
      canOpen,
      canClose,
    })
  }
}

/** 取 `index` 位置前面那一个完整 Unicode 码位——不能直接用
 * `text[index-1]`：那是 UTF-16 code unit，emoji/生僻扩展汉字这类代理对
 * 字符会被切成两半，`codePointAt` 只处理"往后取"的方向，往前取需要
 * 自己判断 `index-1` 是不是低位代理，是的话再往前退一位配对。 */
function codePointBefore(text: string, index: number): number | null {
  if (index <= 0) return null
  const low = text.charCodeAt(index - 1)
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return text.codePointAt(index - 2) ?? null
  }
  return text.codePointAt(index - 1) ?? null
}

function codePointAfter(text: string, index: number): number | null {
  return text.codePointAt(index) ?? null
}

/** 强调符号能不能作为开/闭标记，取决于两侧字符的 flanking 关系——直接
 * 复用 `micromark-extension-cjk-friendly-util`（`parse.ts` 里
 * `cjkFriendlyExtension` 的底层依赖）的字符分类，不自己按 CommonMark
 * 规范原文重新实现一遍。原因：中文标点（，。？！：；等全角标点）紧贴在
 * 闭合标记两侧、后面又紧跟普通汉字（既不是空白也不是标点）时，按标准
 * CommonMark 的 flanking 规则会判定成两边都不 flanking，整段加粗渲染
 * 失败——这是中文场景最常见的写法（"这一问是：**重点内容**下一句"），
 * 换引擎前 streamdown 靠 `@streamdown/cjk` 解决，`parse.ts` 的
 * `parseMarkdown` 已经带上同一个扩展；这里处理的是"还在流式增长的尾部
 * 文本"，如果不用同一套分类规则，会在文本还没写完时把结果算错，写完之后
 * `parseMarkdown` 重新解析出的结果反而变了——违反"流式与最终态必须
 * 一致"这条硬规则。 */
function delimiterCapability(
  text: string,
  absoluteStart: number,
  length: number,
  char: "*" | "_",
): { canOpen: boolean; canClose: boolean } {
  const before = classifyCharacter(codePointBefore(text, absoluteStart))
  const after = classifyCharacter(codePointAfter(text, absoluteStart + length))

  const beforeNonCjkPunctuation = isNonCjkPunctuation(before)
  const beforeSpaceOrNonCjkPunctuation = beforeNonCjkPunctuation || isUnicodeWhitespace(before)
  const afterNonCjkPunctuation = isNonCjkPunctuation(after)
  const afterSpaceOrNonCjkPunctuation = afterNonCjkPunctuation || isUnicodeWhitespace(after)
  const beforeCjkOrIvs = isCjkOrIvs(before)

  const open =
    !afterSpaceOrNonCjkPunctuation || (afterNonCjkPunctuation && (beforeSpaceOrNonCjkPunctuation || beforeCjkOrIvs))
  const close =
    !beforeSpaceOrNonCjkPunctuation || (beforeNonCjkPunctuation && (afterSpaceOrNonCjkPunctuation || isCjk(after)))

  // `_` 比 `*` 多一条"不能用作词内强调"的限制，两侧都紧贴字母数字/汉字的
  // `_`（比如 `user_id`）会被这条规则同时判定成不能开也不能闭。
  if (char === "_") {
    return {
      canOpen: open && (isSpaceOrPunctuation(before) || !close),
      canClose: close && (isSpaceOrPunctuation(after) || !open),
    }
  }
  return { canOpen: open, canClose: close }
}

function findNextOccurrence(
  text: string,
  needle: string,
  fromIndex: number,
  protectedRanges: Array<[number, number]>,
): number | null {
  let searchFrom = fromIndex
  while (searchFrom < text.length) {
    const range = protectedRanges.find((candidate) => candidate[0] <= searchFrom && searchFrom < candidate[1])
    if (range) {
      searchFrom = range[1]
      continue
    }
    const nextRangeStart = protectedRanges.find((candidate) => candidate[0] >= searchFrom)?.[0]
    const segmentEnd = nextRangeStart ?? text.length
    const found = text.indexOf(needle, searchFrom)
    if (found !== -1 && found < segmentEnd) return found
    searchFrom = segmentEnd
  }
  return null
}

/** `*`/`_`/`~~` 单独出现在行首、后面跟着空格或者到行尾都是同一个字符——
 * 分别对应列表项目符号（`* foo`）和分隔线（`***`/`- - -` 这类）。只有
 * `*`/`_`/`~~` 这几种会被误判成块级语法，反引号 run 和 `[`/`![` 不会，
 * 不需要检查。`marker` 现在可能是一整个游程（比如 `****`），判断逻辑不
 * 依赖游程长度，跟原来按单字符/双字符区分时行为一致。 */
function isListOrThematicBreakMarker(text: string, absoluteStart: number, marker: string): boolean {
  if (!"*_~".includes(marker[0])) return false
  const lineStart = text.lastIndexOf("\n", absoluteStart - 1) + 1
  const beforeMarker = text.slice(lineStart, absoluteStart)
  if (!/^ {0,3}$/.test(beforeMarker)) return false // 前面不是行首缩进，肯定不是块级标记

  const lineEnd = text.indexOf("\n", absoluteStart)
  const restOfLine = text.slice(absoluteStart, lineEnd === -1 ? text.length : lineEnd)
  if (marker.length === 1 && /^[*_-] /.test(restOfLine)) return true // 列表项目符号
  const bulletChar = marker[0] === "_" ? "_" : marker[0]
  const thematicBreakRe = new RegExp(`^(?:\\${bulletChar} *){3,}$`)
  return thematicBreakRe.test(restOfLine)
}

/** CommonMark 的反斜杠转义——`\` 后面紧跟一个 ASCII 标点会让那个标点变成
 * 字面量，不再是语法起止符（`3\*4` 里的 `*` 不是强调符）。判断"这个标记
 * 是不是被转义了"要看它前面连续多少个反斜杠：奇数个说明最后一个反斜杠
 * 转义了这个标记本身（`\*` 被转义，`\\*` 是"字面反斜杠 + 真正的标记"，
 * 两个反斜杠先互相抵消），偶数个（包括 0 个）说明没有转义。 */
function isEscaped(text: string, absoluteStart: number): boolean {
  let backslashCount = 0
  let index = absoluteStart - 1
  while (index >= 0 && text[index] === "\\") {
    backslashCount += 1
    index -= 1
  }
  return backslashCount % 2 === 1
}

/** 找出文本里已经闭合的代码区间（围栏代码块 + 行内代码），扫描标记时跳过。 */
function findProtectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let index = 0
  while (index < text.length) {
    const fencedEnd = findFencedCodeEnd(text, index)
    if (fencedEnd !== null) {
      ranges.push([index, fencedEnd])
      index = fencedEnd
      continue
    }
    if (text[index] === "`") {
      const runLength = countRun(text, index, "`")
      const closing = text.indexOf("`".repeat(runLength), index + runLength)
      if (closing !== -1) {
        ranges.push([index, closing + runLength])
        index = closing + runLength
        continue
      }
    }
    index += 1
  }
  return ranges
}

function countRun(text: string, start: number, character: string): number {
  let end = start
  while (text[end] === character) end += 1
  return end - start
}

/** 只识别"已经闭合"的围栏代码块——未闭合的（开到文本末尾）交给
 * mdast-util-from-markdown 自己按 CommonMark 规则处理，不在这里当作
 * 受保护区间（也没有必要：它本来就一直开到末尾，后面没有内容可扫描）。 */
function findFencedCodeEnd(text: string, start: number): number | null {
  if (start > 0 && text[start - 1] !== "\n") return null
  let markerStart = start
  while (text[markerStart] === " " && markerStart - start < 3) markerStart += 1
  const marker = text[markerStart]
  if (marker !== "`" && marker !== "~") return null
  const runLength = countRun(text, markerStart, marker)
  if (runLength < 3) return null

  let lineStart = text.indexOf("\n", markerStart)
  if (lineStart === -1) return null
  lineStart += 1
  while (lineStart < text.length) {
    let contentStart = lineStart
    while (text[contentStart] === " " && contentStart - lineStart < 3) contentStart += 1
    if (text[contentStart] === marker && countRun(text, contentStart, marker) >= runLength) {
      const newline = text.indexOf("\n", contentStart)
      const lineEnd = newline === -1 ? text.length : newline
      const trailing = text.slice(contentStart + countRun(text, contentStart, marker), lineEnd)
      if (/^[ \t]*$/.test(trailing)) return newline === -1 ? text.length : newline + 1
    }
    const newline = text.indexOf("\n", lineStart)
    if (newline === -1) return null
    lineStart = newline + 1
  }
  return null
}
