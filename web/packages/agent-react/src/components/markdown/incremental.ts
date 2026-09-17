import type { Root, RootContent } from "mdast"
import type { HealResult } from "./heal-incomplete"
import { parseMarkdown } from "./parse"

/** 补了闭合符、还没被真正的闭合符证实的行内格式化节点类型——`markPendingNodes`
 * 只给这几种打"待确认"标记，其余节点类型不受影响。 */
const PENDING_NODE_TYPES = new Set(["strong", "emphasis", "delete", "inlineCode"])

/** 递归标记"起始偏移落在补的闭合符影响范围内"的行内格式化节点——渲染层
 * （`render.tsx`）据此加一个"待确认"的展示态属性，纯样式层面的区分，
 * 不影响标签结构，真正的闭合符到达后这个标记自然消失。 */
function markPendingNodes(node: unknown, fromOffset: number): void {
  if (!node || typeof node !== "object") return
  const record = node as Record<string, unknown>
  const type = record.type
  const position = record.position as { start?: { offset?: number } } | undefined
  const startOffset = position?.start?.offset
  if (
    typeof type === "string" &&
    PENDING_NODE_TYPES.has(type) &&
    typeof startOffset === "number" &&
    startOffset >= fromOffset
  ) {
    record.pending = true
  }
  const children = record.children
  if (Array.isArray(children)) {
    for (const child of children) markPendingNodes(child, fromOffset)
  }
}

/**
 * 增量解析缓存：跨帧复用"已经确认不会再变"的块，只重新解析真正在增长的
 * 尾部。算法对齐 vercel/streamdown PR #608（未发版，只做块级冻结，不需要
 * 额外的"冻结代数"概念）——比 DeepSeek Harness 的实现更简单，这里直接采用。
 */
export interface ParseCache {
  /** 当前已知的全部块（冻结 + 尚不稳定的尾部），按源码顺序——上一次
   * 增量解析的完整结果，下一帧从这里的最后一个块的起点开始重新解析
   * （见 `incrementalParse`），不直接拿来渲染。 */
  blocks: RootContent[]
  /** 上一次成功走增量路径时的完整输入，用于判断新输入是不是纯追加。 */
  input: string
  /** 是否已经在文档里见过定义语法——一旦见过就一直为 true（退化成整篇
   * 重新解析是"一票否决、不会再变回增量路径"的单向状态），不需要每帧
   * 重新确认已经扫过的部分。 */
  hasDefinition: boolean
  /** 已经确认"从文档开头到这个偏移量之间的完整行都不含定义语法"的进度——
   * 一定落在某一行的行首（要么是 0，要么紧跟在某个 `\n` 之后），下一次
   * 只需要从这里往后扫新增的文本，不用把已经扫过的部分重新跑一遍正则。
   * 最后一行只要还没被 `\n` 收尾就永远不推进过它的行首——它可能还在
   * 增长，提前当作"已确认无定义"会漏检定义语法后半截还没到达的情况。
   * 只统计不在围栏代码块内的行——代码示例里出现 `[ref]: url` 形状的
   * 文本很常见（这本身就是个 markdown 渲染器项目，模型很可能给出这样的
   * 教学示例），真按字面匹配会永久误判成"文档里有定义语法"，之后每一帧
   * 都退化成整篇 O(N) 重新解析，直接抵消增量解析本来要解决的性能问题；
   * 见 `updateDefinitionScan`。 */
  definitionScanOffset: number
  /** `definitionScanOffset` 这个位置是不是落在一个还没闭合的围栏代码块
   * 内部——跨帧持续，配合 `fenceChar`/`fenceLength` 判断后续新增的行
   * 是不是"闭合围栏"，不是每次都从头重新判断整篇文本的围栏嵌套状态。 */
  insideFencedCode: boolean
  fenceChar: string | null
  fenceLength: number
}

export function createParseCache(): ParseCache {
  return {
    blocks: [],
    input: "",
    hasDefinition: false,
    definitionScanOffset: 0,
    insideFencedCode: false,
    fenceChar: null,
    fenceLength: 0,
  }
}

/**
 * 链接引用定义（`[label]: url`）和脚注定义（`[^label]: ...`）可能定义在
 * 文档任意位置、被文档任意位置引用——增量解析只看得到尾部文本，看不到更
 * 早的块里定义的引用，可能导致结果和整篇重新解析不一致。这是 streamdown
 * PR #608 自己代码里的已知限制，照抄这个保守判断，不去解决它：只要文档
 * 里出现过这两种定义语法，就不走增量路径，退化成整篇重新解析。
 *
 * 检测本身不能每帧对全量累积文本重新跑一遍正则（那会把这层判断本身变成
 * 又一个 O(N²) 来源，抵消掉增量解析省下来的成本）——`cache.hasDefinition`
 * 一旦确认过就不再重新扫描，`cache.definitionScanOffset` 记录"已经确认
 * 无定义的完整行"扫到哪，每次只扫真正新增的那一段。
 */
const DEFINITION_LINE_RE = /^ {0,3}\[[^\]\n]+\]:/
const FENCE_START_RE = /^ {0,3}(`{3,}|~{3,})/

function isFenceCloseLine(line: string, char: string, length: number): boolean {
  return new RegExp(`^ {0,3}\\${char}{${length},}[ \\t]*$`).test(line)
}

interface DefinitionScanState {
  hasDefinition: boolean
  scanOffset: number
  insideFencedCode: boolean
  fenceChar: string | null
  fenceLength: number
}

/** 按行扫描 `input` 里 `fromOffset` 之后的部分，判断是否出现过定义语法——
 * 跳过围栏代码块内部的内容，代码示例里出现 `[ref]: url` 这种形状的文本
 * 不算数（这本身是个 markdown 渲染器项目，模型给这类教学示例的概率不低，
 * 按字面匹配会永久误判成"文档里有定义语法"）。只推进到"完整行"——最后
 * 一行只要还没被 `\n` 收尾就每次都重新看，可能刚好长出闭合的 `]:` 或者
 * 刚好长成一个围栏起始行。 */
function scanForDefinitionSyntax(input: string, fromOffset: number, initial: DefinitionScanState): DefinitionScanState {
  let scanFrom = fromOffset
  let insideFencedCode = initial.insideFencedCode
  let fenceChar = initial.fenceChar
  let fenceLength = initial.fenceLength

  while (scanFrom <= input.length) {
    const newlineIndex = input.indexOf("\n", scanFrom)
    const isCompleteLine = newlineIndex !== -1
    const lineEnd = isCompleteLine ? newlineIndex : input.length
    const line = input.slice(scanFrom, lineEnd)

    if (insideFencedCode) {
      if (isCompleteLine && fenceChar && isFenceCloseLine(line, fenceChar, fenceLength)) {
        insideFencedCode = false
        fenceChar = null
      }
    } else {
      const fenceMatch = isCompleteLine ? FENCE_START_RE.exec(line) : null
      if (fenceMatch) {
        insideFencedCode = true
        fenceChar = fenceMatch[1][0]
        fenceLength = fenceMatch[1].length
      } else if (DEFINITION_LINE_RE.test(line)) {
        return { hasDefinition: true, scanOffset: scanFrom, insideFencedCode, fenceChar, fenceLength }
      }
    }

    if (!isCompleteLine) break
    scanFrom = newlineIndex + 1
  }

  return { hasDefinition: false, scanOffset: scanFrom, insideFencedCode, fenceChar, fenceLength }
}

/** 更新 `cache` 的定义语法检测状态并返回是否命中——直接读写传入的
 * `cache` 对象，调用方随后会把这份 cache（连同其它字段）整体存回去，
 * 这里提前改的这几个字段不会被后续赋值覆盖。 */
function updateDefinitionScan(cache: ParseCache, input: string): boolean {
  if (cache.hasDefinition) return true
  const result = scanForDefinitionSyntax(input, cache.definitionScanOffset, {
    hasDefinition: false,
    scanOffset: cache.definitionScanOffset,
    insideFencedCode: cache.insideFencedCode,
    fenceChar: cache.fenceChar,
    fenceLength: cache.fenceLength,
  })
  cache.hasDefinition = result.hasDefinition
  cache.definitionScanOffset = result.scanOffset
  cache.insideFencedCode = result.insideFencedCode
  cache.fenceChar = result.fenceChar
  cache.fenceLength = result.fenceLength
  return result.hasDefinition
}

/**
 * 一个块只有在"以空行结尾，且后面至少还有两个块"时才能确定不会再被后续
 * 内容改写——最后一个块必然是当前解析前沿，倒数第二个块是安全边际。取
 * 倒数第三个块及之前的块作为安全冻结区。
 */
/** 导出给增量解析等价性质测试用——测试要拿它对"整篇重新解析"的结果算出
 * 同样的 `suppressPendingTableTail` 范围，才能公平比较两条路径的输出。 */
export function countStableBlocks(blockCount: number): number {
  return Math.max(0, blockCount - 2)
}

/** 递归地把节点及其子节点的 position.offset 平移 delta——尾部单独解析出来
 * 的节点，offset 是相对尾部文本的，需要平移回相对完整输入的绝对偏移，
 * 后续渲染层按偏移做缓存 key 才不会跟冻结前缀的块撞在一起。 */
function shiftPositions(node: unknown, delta: number): void {
  if (!node || typeof node !== "object") return
  const record = node as Record<string, unknown>
  const position = record.position as
    | { start?: { offset?: number }; end?: { offset?: number } }
    | undefined
  if (position?.start && typeof position.start.offset === "number") {
    position.start.offset += delta
  }
  if (position?.end && typeof position.end.offset === "number") {
    position.end.offset += delta
  }
  const children = record.children
  if (Array.isArray(children)) {
    for (const child of children) shiftPositions(child, delta)
  }
}

export interface IncrementalResult {
  root: Root
  cache: ParseCache
}

/**
 * GFM 表格语法要求看到完整的分隔行（`| --- | --- |`）才能被识别成表格——
 * 分隔行写完之前，哪怕表头行已经写完，也只能被解析成普通段落（字面显示
 * 竖线文字）。这段还没确定的段落在流式过程中会先原样吐出竖线文字、
 * 分隔行一凑齐又整个跳变成表格，观感是先闪一段乱码文字再突然变表格。
 *
 * 只对*尚不稳定*的尾部段落做这个判断——一旦冻结（后面已经跟了两个块，
 * 确定不会再变成表格），原样正常显示，不影响真正就是普通段落的内容。
 */
const PENDING_TABLE_LINE_RE = /^ {0,3}\|/

function looksLikePendingTable(node: RootContent): boolean {
  if (node.type !== "paragraph" || node.children.length === 0) return false
  const first = node.children[0]
  return first.type === "text" && PENDING_TABLE_LINE_RE.test(first.value)
}

/** 用一个不渲染任何内容的占位节点替换掉"疑似正在长成表格、还没能确定"的
 * 尾部段落——憋到确定下来（变成真正的 table，或者冻结成确定的普通段落）
 * 再显示，不把过程中的原始竖线文字暴露给用户。导出给测试用：增量等价性质
 * 测试要拿它对"整篇重新解析"的结果做同样的处理，才能验证增量路径没有
 * 引入*额外*的差异（这里的差异是刻意的显示层降级，两边都做才是公平对比）。 */
export function suppressPendingTableTail(blocks: RootContent[], verifiedCount: number): RootContent[] {
  let mutated: RootContent[] | null = null
  for (let index = verifiedCount; index < blocks.length; index += 1) {
    if (!looksLikePendingTable(blocks[index])) continue
    if (!mutated) mutated = blocks.slice()
    mutated[index] = { type: "html", value: "", position: blocks[index].position } as RootContent
  }
  return mutated ?? blocks
}

const EMPTY_DEFINITION_STATE: DefinitionScanState = {
  hasDefinition: false,
  scanOffset: 0,
  insideFencedCode: false,
  fenceChar: null,
  fenceLength: 0,
}

/** 只对"最后一个块"（真正还在增长的那个前沿）做未闭合标记补全——空行
 * 已经把它前面的块终结了，行内格式化的作用域不会跨越空行，那些块内部
 * 有没有未闭合标记是已经确定的事实（真没闭合就该按字面量展示，不是
 * "还没写完"），不需要也不应该被 healTail 影响。之前的实现对*整段*
 * 尾部文本（可能包含好几个已经封口的块）一起 heal，补的闭合符加在整段
 * 文本的最末尾，而不是"实际未闭合标记所在的那个块"的末尾——比如
 * "First **bold\n\nSecond" 会把 `**` 错误地""借"到 Second 段落末尾去
 * 闭合，两段都因此渲染错误。只处理最后一个块，从根上避免这类跨块污染，
 * 也让"冻结时展示的版本要不要保留"这个问题变得没有意义：会被冻结的块
 * 从来不是这里处理的对象，天然不存在"冻结时是补全过的、下一帧又变回
 * 原始节点"的落差。 */
function healLastBlock(
  sourceText: string,
  blocks: RootContent[],
  healTail: (text: string) => HealResult,
): RootContent[] {
  if (blocks.length === 0) return blocks
  const lastIndex = blocks.length - 1
  const start = blocks[lastIndex].position?.start.offset
  if (start === undefined) return blocks
  const lastBlockText = sourceText.slice(start)
  const healed = healTail(lastBlockText)
  if (healed.text === lastBlockText) return blocks // 没有需要补的地方，原样返回，保留节点引用不变
  const healedRoot = parseMarkdown(healed.text)
  if (healed.pendingFromOffset !== null) markPendingNodes(healedRoot, healed.pendingFromOffset)
  shiftPositions(healedRoot, start)
  return [...blocks.slice(0, lastIndex), ...healedRoot.children]
}

/** 根据已经解析好的 `blocks`（原始、未经 heal 处理）算出这一帧要渲染的
 * 内容并推进缓存——`input`/`hasDefinition` 等字段已经在调用方确定好，
 * 这里只负责：算冻结边界（供 `suppressPendingTableTail` 用，纯展示层面
 * 的判断，不影响下一帧重新解析从哪里切）、按需 heal 最后一个块。
 * `healLastBlock` 只可能换掉数组最后一个元素，冻结边界（倒数第三个块
 * 及之前）必然落在最后一个元素之前，所以冻结前缀部分不管有没有 heal 都
 * 是同一批节点引用，不需要单独维护一份"已展示版本"跟 `blocks` 区分开。
 * `input === cache.input`（内容没变，重复调用）和真正推进了一帧走的是
 * 同一套逻辑，避免内容没变化时露出跟推进时不一致的展示。 */
function renderFromBlocks(
  baseCache: ParseCache,
  blocks: RootContent[],
  healTail: ((text: string) => HealResult) | undefined,
): IncrementalResult {
  const verifiedCount = countStableBlocks(blocks.length)
  const nextCache: ParseCache = { ...baseCache, blocks }

  const renderBlocks = healTail ? healLastBlock(nextCache.input, blocks, healTail) : blocks
  const finalBlocks = suppressPendingTableTail(renderBlocks, verifiedCount)
  return { root: { type: "root", children: finalBlocks }, cache: nextCache }
}

function fullReparse(input: string, healTail?: (text: string) => HealResult): IncrementalResult {
  const root = parseMarkdown(input)
  // 这条路径本来就要为整篇重新解析付出一次 O(N) 的代价（不管是不是因为
  // 检测到了定义语法），顺带在这里把定义语法的扫描状态重新建立一遍不会
  // 增加量级——只有增量路径那条"每帧都要跑一次"的高频路径才需要省这个。
  const definitionScan = scanForDefinitionSyntax(input, 0, EMPTY_DEFINITION_STATE)
  const baseCache: ParseCache = {
    blocks: root.children,
    input,
    hasDefinition: definitionScan.hasDefinition,
    definitionScanOffset: definitionScan.scanOffset,
    insideFencedCode: definitionScan.insideFencedCode,
    fenceChar: definitionScan.fenceChar,
    fenceLength: definitionScan.fenceLength,
  }
  return renderFromBlocks(baseCache, root.children, healTail)
}

export interface IncrementalParseOptions {
  /** streaming 模式下，在把"最后一个尚不稳定的块"渲染出来之前先过一遍
   * 未闭合语法降级（给还没等到闭合符的自配对标记在末尾补上闭合符，让
   * 它按最终形态渲染，只在对应节点上打一个"待确认"标记）。这一层健壮性
   * 处理只影响*这一帧的显示*，不参与缓存/偏移量的持久化——补的闭合符会
   * 改变字符串长度，如果拿它算出来的 offset 去驱动下一次的切片位置，
   * 长度差会累积成偏移量错位，往后每一次切片都会切错地方。所以 `cache.blocks`
   * 全程只认*原始未处理*文本解析出来的结果；这一层只用来现算现扔地重新
   * 渲染最后那一个尚不稳定的块，每帧都重新做一遍，不持久化，不会有偏移量
   * 累积错位的问题。 */
  healTail?: (text: string) => HealResult
}

/**
 * 给定当前完整目标文本，返回可以直接渲染的 mdast 根节点，以及供下一次调用
 * 复用的缓存。纯函数——不持有状态，调用方（渲染组件）自己在 ref 里存
 * `ParseCache` 并逐帧传进来。
 */
export function incrementalParse(
  cache: ParseCache,
  input: string,
  options: IncrementalParseOptions = {},
): IncrementalResult {
  if (input === cache.input) {
    return renderFromBlocks(cache, cache.blocks, options.healTail)
  }
  if (!input.startsWith(cache.input)) {
    return fullReparse(input, options.healTail)
  }
  // 只有确认是纯追加之后，`cache.definitionScanOffset` 记录的偏移量才是
  // 对得上 `input` 的——纯替换/内容变短的情况已经在上面 fullReparse 掉了，
  // 不会带着上一轮的扫描进度去切一段不相关内容的字符串。
  if (updateDefinitionScan(cache, input)) {
    return fullReparse(input, options.healTail)
  }

  // 只从"上一帧已知的最后一个块"的起点开始重新解析，不是从"冻结边界"
  // （需要后面再跟两个块才推进，见 `countStableBlocks`）开始——冻结边界
  // 只是"这个块可以安全复用同一个 React 元素引用"这条渲染层保证需要的
  // 安全边际，跟"这个块的内容本身还会不会变"是两件事：一个块只要不是
  // 当前解析到的最后一个，它的内容就已经确定，不需要每帧重新喂给
  // `parseMarkdown`。之前从冻结边界开始重新解析，会让"已经确定成型、
  // 只是还没跨过冻结安全边际"的那一两个块被反复重新解析——单个块本身
  // 较大（比如一张还没被后续内容终结的表格）时，这部分是纯浪费的重复
  // 工作，累积起来是真实卡顿的来源（在一条 12K 字符、143 个块的真实回复
  // 上实测过）。
  const previousBlocks = cache.blocks
  const reparseStart =
    previousBlocks.length > 0 ? (previousBlocks[previousBlocks.length - 1].position?.start.offset ?? 0) : 0
  const stableBlocks = previousBlocks.slice(0, previousBlocks.length - 1)

  const reparseText = input.slice(reparseStart)
  const reparseRoot = parseMarkdown(reparseText)
  shiftPositions(reparseRoot, reparseStart)

  const combinedBlocks = [...stableBlocks, ...reparseRoot.children]
  const baseCache: ParseCache = { ...cache, input }
  return renderFromBlocks(baseCache, combinedBlocks, options.healTail)
}
