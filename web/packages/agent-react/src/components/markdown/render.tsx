import type {
  Blockquote,
  Code,
  Definition,
  Delete,
  Emphasis,
  FootnoteDefinition,
  FootnoteReference,
  Heading,
  Html,
  Image,
  ImageReference,
  InlineCode,
  Link,
  LinkReference,
  List,
  ListItem,
  Paragraph,
  Root,
  RootContent,
  Strong,
  Table,
  TableCell,
  TableRow,
  Text,
} from "mdast"
import { Fragment, createElement, type ReactNode } from "react"
import { parseMarkdown } from "./parse"
import {
  DEFAULT_ALLOWED_TAGS,
  filterAttributes,
  normalizeBooleanAttributes,
  ownLookup,
  parseSingleTag,
  sanitizeUrl,
  type AllowedTags,
} from "./sanitize"
import type { CodeBlockOverrides, MarkdownComponents, RawHtmlPlugin } from "./types"

export interface RenderContext {
  components?: MarkdownComponents
  allowedTags: AllowedTags
  rawHtmlPlugins?: RawHtmlPlugin[]
  codeBlockOverrides?: CodeBlockOverrides
  /** 收集渲染过程中遇到的脚注定义，root 渲染完之后统一在文末生成脚注区。
   * 由 `collectFootnoteMetadata` 在渲染前对完整树做一次独立遍历填好，
   * `renderNode` 只读不写——见该函数的注释，原因是按块缓存命中时会跳过
   * `renderNode`，不能再依赖它的遍历顺序当副作用来源。 */
  footnoteDefinitions: Map<string, FootnoteDefinition>
  /** 脚注按"引用点第一次出现的顺序"编号（1、2、3……），不是按标识符文本
   * 本身——`[^note]` 应该显示成"1"而不是字面量"note"，跟 GFM 脚注惯例
   * 和迁移前 streamdown 的行为一致。 */
  footnoteOrder: Map<string, number>
  /** 同一个脚注标识符可能被正文引用不止一次（`[^note]` 出现两次）——每个
   * 引用点必须有自己独立的 id，不能都叫 `fnref-note`（重复 id 是无效
   * HTML，`aria-describedby` 和跳转都只能找到第一个）；这张表记录每个
   * 标识符已经生成过的引用点 id，脚注区据此给每一次引用各自渲染一条
   * 回链，而不是只有第一次引用能跳回去。 */
  footnoteRefIds: Map<string, string[]>
  /** 每一个具体的 `footnoteReference` 节点对象自己分到的引用点 id——
   * `footnoteRefIds` 是按标识符聚合的完整列表（脚注区渲染全部回链要用），
   * 但单个引用点在正文里渲染自己的 `id` 属性时，需要知道"我是这个标识符
   * 第几次出现"，而按块缓存命中会跳过一部分引用点节点的渲染调用，不能在
   * `renderNode` 遍历时临时数"目前见过几次"来推算——用节点对象本身的
   * 引用当 key，跟渲染是否命中缓存无关。 */
  footnoteRefIdByNode: WeakMap<FootnoteReference, string>
  /** 流式模式下，当前这一帧顶层块列表里的最后一个节点——`codeBlockOverrides`
   * 那类接管整块渲染的覆盖组件（比如 mermaid 图表）不能对"还可能是最后一
   * 块、围栏还没写完"的代码块生效：围栏没闭合时这段代码的内容每一帧都在
   * 变，如果立刻挂载覆盖组件，它会对着一堆语法上通常无效的半截内容反复
   * 触发一次昂贵的渲染/解析，界面观感是卡顿甚至短暂报错。只有确认后面已
   * 经跟上了别的内容（围栏必然已经闭合，不然 CommonMark 不会开始下一个
   * 块），或者已经不在流式模式，才让覆盖组件接管。 */
  lastTopLevelNode: unknown
  isStreaming: boolean
  /** 引用式链接/图片（`[text][ref]` + `[ref]: url`）的定义表——mdast 只有
   * 定义真的存在时才会把引用节点解析成 linkReference/imageReference（没
   * 匹配上定义的引用，解析阶段就已经退化成字面量文本节点，不会走到这里），
   * 所以渲染时按 identifier 查这张表理论上总能查到；查不到时降级成只渲染
   * children（对链接）或者不渲染（对图片），不让整段内容凭空消失。 */
  definitions: Map<string, Definition>
}

/** 递归收集整棵树里的 `definition` 节点——引用式链接/图片的定义可以出现在
 * 文档任意位置（包括引用点之前或之后、嵌套在 blockquote/list 内部），
 * 渲染 linkReference/imageReference 之前必须先有这张完整的表，不能等
 * 渲染到 definition 节点那一刻才收集（那时引用点可能已经渲染过了）。 */
export function collectDefinitions(root: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>()
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    const record = node as Record<string, unknown>
    if (record.type === "definition") {
      const definition = record as unknown as Definition
      // CommonMark：重复的引用标签取第一个定义，不是最后一个。
      if (!definitions.has(definition.identifier)) definitions.set(definition.identifier, definition)
    }
    const children = record.children
    if (Array.isArray(children)) for (const child of children) visit(child)
  }
  visit(root)
  return definitions
}

export interface FootnoteMetadata {
  footnoteDefinitions: Map<string, FootnoteDefinition>
  footnoteOrder: Map<string, number>
  footnoteRefIds: Map<string, string[]>
  footnoteRefIdByNode: WeakMap<FootnoteReference, string>
}

/** 独立于渲染遍历、单独对完整树做一次收集——脚注编号/引用点 id/定义内容
 * 原来是 `renderNode` 遍历到 `footnoteReference`/`footnoteDefinition`
 * 节点时顺手填的副作用，但 `renderMdastRoot` 的按块缓存命中时会完全
 * 跳过 `renderNode`：一段脚注引用/定义所在的块一旦被冻结，后续帧里这
 * 几张表就再也不会被重新填充，脚注区可能因此整体消失，或者冻结边界前后
 * 混进两套不完整的编号，跟真实点开的顺序对不上。做法上跟 `collectDefinitions`
 * 一致：对当前这一帧完整的树做一次独立遍历，不依赖某个节点是不是真的
 * 走过了渲染。 */
export function collectFootnoteMetadata(root: Root): FootnoteMetadata {
  const footnoteDefinitions = new Map<string, FootnoteDefinition>()
  const footnoteOrder = new Map<string, number>()
  const footnoteRefIds = new Map<string, string[]>()
  const footnoteRefIdByNode = new WeakMap<FootnoteReference, string>()
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    const record = node as Record<string, unknown>
    if (record.type === "footnoteReference") {
      const reference = record as unknown as FootnoteReference
      if (!footnoteOrder.has(reference.identifier)) footnoteOrder.set(reference.identifier, footnoteOrder.size + 1)
      const existingRefs = footnoteRefIds.get(reference.identifier) ?? []
      const occurrence = existingRefs.length + 1
      const refId =
        occurrence === 1 ? `fnref-${reference.identifier}` : `fnref-${reference.identifier}-${occurrence}`
      footnoteRefIds.set(reference.identifier, [...existingRefs, refId])
      footnoteRefIdByNode.set(reference, refId)
    } else if (record.type === "footnoteDefinition") {
      const definition = record as unknown as FootnoteDefinition
      if (!footnoteDefinitions.has(definition.identifier)) {
        footnoteDefinitions.set(definition.identifier, definition)
      }
    }
    const children = record.children
    if (Array.isArray(children)) for (const child of children) visit(child)
  }
  visit(root)
  return { footnoteDefinitions, footnoteOrder, footnoteRefIds, footnoteRefIdByNode }
}


/** `incremental.ts` 的 `markPendingNodes` 给"补了闭合符、还没被真正闭合符
 * 证实"的行内格式化节点打的标记——渲染层只加一个 `data-markdown-pending`
 * 属性给调用方按需做样式区分（比如降低透明度），不影响标签本身；真正的
 * 闭合符到达后这个属性自然消失，DOM 节点全程不会被替换。 */
function pendingProps(node: object): Record<string, unknown> {
  return (node as { pending?: boolean }).pending ? { "data-markdown-pending": "true" } : {}
}

function componentFor(context: RenderContext, tagName: string): MarkdownComponents[string] | undefined {
  return ownLookup(context.components, tagName)
}

function renderIntrinsic(
  context: RenderContext,
  tagName: string,
  props: Record<string, unknown>,
  key: string | number,
  children?: ReactNode,
): ReactNode {
  const Component = componentFor(context, tagName)
  const finalProps = { ...props, key, ...(children !== undefined ? { children } : {}) }
  return createElement(Component ?? tagName, finalProps)
}

function renderChildren(nodes: RootContent[] | undefined, context: RenderContext): ReactNode[] {
  if (!nodes) return []
  return groupCustomTags(nodes, context).map((node, index) => renderNode(node, context, index))
}

/** mdast 里没有"自定义标签"这个节点类型——`<system-reminder>...</system-reminder>`
 * 这类标签落在同一层级的一串 `html` 开始标签节点 + 中间的普通节点 + `html`
 * 结束标签节点。这里做一次同级扫描，把在 `allowedTags` 里声明过的开始/
 * 结束标签配对，重新分组成一个合成的 "customElement" 节点交给渲染层
 * 处理；不成对、或者标签名不在白名单里的 `html` 节点原样保留，交给下面
 * `renderHtmlNode` 按"转义成文本"的默认安全策略处理。 */
type CustomElementNode = {
  type: "blade-custom-element"
  tagName: string
  attributes: Record<string, string>
  children: RootContent[]
}

function groupCustomTags(
  nodes: RootContent[],
  context: RenderContext,
): Array<RootContent | CustomElementNode> {
  const result: Array<RootContent | CustomElementNode> = []
  let index = 0
  while (index < nodes.length) {
    const node = nodes[index]
    const opening = node.type === "html" ? parseSingleTag((node as Html).value) : null
    if (opening && !opening.isClosing && !opening.isSelfClosing && ownLookup(context.allowedTags, opening.tagName)) {
      const closingIndex = findMatchingClose(nodes, index + 1, opening.tagName)
      if (closingIndex !== -1) {
        result.push({
          type: "blade-custom-element",
          tagName: opening.tagName,
          attributes: filterAttributes(opening.tagName, opening.attributes, context.allowedTags),
          children: nodes.slice(index + 1, closingIndex) as RootContent[],
        })
        index = closingIndex + 1
        continue
      }
    }
    // 没有空行分隔开始/结束标签时，CommonMark 的 HTML 块规则会把整段
    // `<tag>...</tag>`（包括中间的内容）合并解析成同一个 html 叶子节点，
    // 不会像"标签和内容之间有空行"那种写法一样拆成开始标签、内容、结束
    // 标签三个独立的同级节点——这是 `<details>` 这类容器标签更自然、更
    // 常见的写法（模型很少特意插空行）。上面 `parseSingleTag` 只认"整段
    // 就是一个标签"，这种情况会返回 null，这里再专门识别一次。
    if (node.type === "html" && !opening) {
      const wrapped = parseWrappedHtmlBlock((node as Html).value, context.allowedTags)
      if (wrapped) {
        const innerRoot = parseMarkdown(wrapped.innerContent)
        result.push({
          type: "blade-custom-element",
          tagName: wrapped.tagName,
          attributes: filterAttributes(wrapped.tagName, wrapped.attributes, context.allowedTags),
          children: innerRoot.children,
        })
        // 结束标签后面还跟着别的内容——CommonMark 的 HTML 块规则会把"标签
        // 后面紧跟的更多行"一起吞进同一个节点，不只是这一个标签而已（比如
        // `<details>` 整段合并进来的 value 里，`<summary>...</summary>`
        // 后面还接着正文）。剩下这段递归当独立的 markdown 重新解析，再走
        // 一遍同样的分组逻辑——它自己内部也可能还包着别的自定义标签。
        if (wrapped.remainder.trim().length > 0) {
          const remainderRoot = parseMarkdown(wrapped.remainder)
          result.push(...groupCustomTags(remainderRoot.children, context))
        }
        index += 1
        continue
      }
    }
    result.push(node)
    index += 1
  }
  return result
}

/** 识别"开始标签、内容、结束标签被 CommonMark 合并解析成同一个 html 节点"
 * 这种情况——`parseSingleTag` 只处理"整段字符串就是一个标签"，这里额外
 * 处理"字符串开头是一个开始标签、结尾是它自己的结束标签、中间夹着别的
 * 内容"这种更常见的写法。中间如果嵌套了同名标签，靠深度计数找到真正
 * 匹配的那一个结束标签，不会被内层的结束标签提前截断。 */
function parseWrappedHtmlBlock(
  value: string,
  allowedTags: AllowedTags,
): { tagName: string; attributes: Record<string, string>; innerContent: string; remainder: string } | null {
  const openMatch = /^<([a-zA-Z][\w-]*)(?:\s+[^<>]*)?\s*>/.exec(value)
  if (!openMatch) return null
  const tagName = openMatch[1].toLowerCase()
  if (ownLookup(allowedTags, tagName) === undefined) return null
  const openTagParsed = parseSingleTag(openMatch[0])
  if (!openTagParsed) return null

  const tagRe = new RegExp(`<(/)?${tagName}\\b[^>]*?(/)?>`, "gi")
  tagRe.lastIndex = openMatch[0].length
  let depth = 0
  for (let match = tagRe.exec(value); match !== null; match = tagRe.exec(value)) {
    const isClosing = match[1] === "/"
    const isSelfClosing = !isClosing && match[2] === "/"
    if (isSelfClosing) continue
    if (!isClosing) {
      depth += 1
      continue
    }
    if (depth > 0) {
      depth -= 1
      continue
    }
    // 找到跟开始标签同一层的结束标签——CommonMark 的 HTML 块规则会把
    // "结束标签后面紧跟的更多行"一起吞进同一个节点（直到真正遇到空行
    // 才算这个 html 块结束），不是只有这一个标签，后面这段交给调用方
    // 当独立内容重新处理。
    return {
      tagName,
      attributes: openTagParsed.attributes,
      innerContent: value.slice(openMatch[0].length, match.index),
      remainder: value.slice(match.index + match[0].length),
    }
  }
  return null
}

function findMatchingClose(nodes: RootContent[], fromIndex: number, tagName: string): number {
  let depth = 0
  for (let index = fromIndex; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (node.type !== "html") continue
    const parsed = parseSingleTag((node as Html).value)
    if (!parsed) continue
    if (!parsed.isClosing && !parsed.isSelfClosing && parsed.tagName === tagName) {
      depth += 1
      continue
    }
    if (parsed.isClosing && parsed.tagName === tagName) {
      if (depth === 0) return index
      depth -= 1
    }
  }
  return -1
}

function renderNode(
  node: RootContent | CustomElementNode,
  context: RenderContext,
  key: string | number,
): ReactNode {
  switch (node.type) {
    case "blade-custom-element":
      return renderCustomElement(node, context, key)
    case "paragraph":
      return renderIntrinsic(context, "p", {}, key, renderChildren((node as Paragraph).children, context))
    case "heading": {
      const heading = node as Heading
      return renderIntrinsic(
        context,
        `h${heading.depth}`,
        {},
        key,
        renderChildren(heading.children, context),
      )
    }
    case "thematicBreak":
      return renderIntrinsic(context, "hr", {}, key)
    case "blockquote":
      return renderIntrinsic(
        context,
        "blockquote",
        {},
        key,
        renderChildren((node as Blockquote).children, context),
      )
    case "list": {
      const list = node as List
      const tag = list.ordered ? "ol" : "ul"
      // SDK 自带的 scoped-preflight.css 把 ul/ol 的 list-style 整体重置成
      // none（对齐 Tailwind preflight 的做法），这里必须显式声明列表样式
      // 才能补回来，不然宿主没有另外的 Tailwind base 样式时列表就是一堆
      // 没有项目符号的裸文本。class 名沿用替换前 streamdown 的写法；
      // `contains-task-list` 同样沿用它的命名——任务列表项不应该在 checkbox
      // 旁边再多一个项目符号，`style.css` 靠这个 class 把 marker 去掉。
      const hasTaskItem = list.children.some((item) => typeof item.checked === "boolean")
      const listStyleClass = list.ordered
        ? "list-inside list-decimal whitespace-normal [li_&]:pl-6"
        : "list-inside list-disc whitespace-normal [li_&]:pl-6"
      const props: Record<string, unknown> = {
        className: hasTaskItem ? `${listStyleClass} contains-task-list` : listStyleClass,
      }
      if (list.ordered && typeof list.start === "number" && list.start !== 1) props.start = list.start
      return renderIntrinsic(
        context,
        tag,
        props,
        key,
        list.children.map((item, index) => renderListItem(item, list, context, index)),
      )
    }
    case "table": {
      const table = node as Table
      const [headRow, ...bodyRows] = table.children
      // 宽表格要横向滚动而不是撑破窄容器——包一层带 overflow-x 的外壳，
      // `style.css` 的 `.blade-chat-table-wrapper` 规则负责实际的滚动样式。
      return createElement(
        "div",
        { key, className: "blade-chat-table-wrapper" },
        renderIntrinsic(context, "table", {}, "table", [
          headRow
            ? renderIntrinsic(context, "thead", {}, "thead", [
                renderTableRow(headRow, table.align, context, 0, true),
              ])
            : null,
          renderIntrinsic(
            context,
            "tbody",
            {},
            "tbody",
            bodyRows.map((row, index) => renderTableRow(row, table.align, context, index, false)),
          ),
        ]),
      )
    }
    case "code": {
      const code = node as Code
      const rawOverride = code.lang ? ownLookup(context.codeBlockOverrides, code.lang) : undefined
      // 这个代码块是不是"当前这一帧最后一块、围栏可能还没写完"——只在这种
      // 时候暂缓覆盖组件接管，见 RenderContext.lastTopLevelNode 的注释。
      // 不能只跟顶层最后一个节点做引用相等：嵌套在 blockquote/list 里的
      // 代码块永远不可能等于顶层节点本身（它的容器才是），引用相等会让
      // 嵌套场景永远判定成"已经确定"，覆盖组件照样对着每一帧的半截内容
      // 反复挂载。改成比较绝对字符偏移——这个代码块的结束位置如果正好等于
      // 当前解析前沿（顶层最后一个节点的结束位置），说明它是"贴着文档
      // 当前末尾"的内容，不管嵌套多深都可能还在增长；一旦后面确定跟上了
      // 别的内容，两个偏移量就不会再相等。
      const mightStillBeGrowing =
        context.isStreaming &&
        code.position?.end.offset !== undefined &&
        code.position.end.offset === (context.lastTopLevelNode as RootContent | null)?.position?.end.offset
      const Override = mightStillBeGrowing ? undefined : rawOverride
      if (Override) return createElement(Override, { key, code: code.value })
      const className = code.lang ? `language-${code.lang}` : undefined
      return renderIntrinsic(context, "pre", {}, key, [
        renderIntrinsic(
          context,
          "code",
          // 用字符偏移量而不是行号：增量解析里冻结前缀和尾部是分两次单独
          // 解析的（`incremental.ts` 的 `shiftPositions` 只搬移了 offset，
          // 没有跟着搬移 line/column），尾部重新解析出来的节点 line 永远从
          // 1 数起，冻结边界一推进这个值就会变，两个不同位置的代码块也
          // 可能撞上同一个相对行号——offset 全程是相对整篇输入的绝对值，
          // 才是跨帧稳定、真正唯一的标识。
          { className, "data-block-offset": code.position?.start.offset },
          "code",
          `${code.value}\n`,
        ),
      ])
    }
    case "html":
      return renderHtmlNode(node as Html, context, key)
    case "text":
      return (node as Text).value
    case "emphasis":
      return renderIntrinsic(
        context,
        "em",
        pendingProps(node),
        key,
        renderChildren((node as Emphasis).children, context),
      )
    case "strong":
      return renderIntrinsic(
        context,
        "strong",
        pendingProps(node),
        key,
        renderChildren((node as Strong).children, context),
      )
    case "delete":
      return renderIntrinsic(
        context,
        "del",
        pendingProps(node),
        key,
        renderChildren((node as Delete).children, context),
      )
    case "inlineCode":
      return renderIntrinsic(context, "code", pendingProps(node), key, (node as InlineCode).value)
    case "link": {
      const link = node as Link
      const href = sanitizeUrl(link.url)
      const children = renderChildren(link.children, context)
      // 危险协议整个链接都不生成——不是"给个没有 href 的 <a>"，那样看起来
      // 还是可点的普通文字，反而更容易被当成正常链接误导用户。
      if (href === undefined) return createElement(Fragment, { key }, ...children)
      return renderIntrinsic(context, "a", { href, title: link.title ?? undefined }, key, children)
    }
    case "image": {
      const image = node as Image
      const src = sanitizeUrl(image.url)
      if (src === undefined) return null
      return renderIntrinsic(context, "img", { src, alt: image.alt ?? "", title: image.title ?? undefined }, key)
    }
    case "linkReference": {
      const reference = node as LinkReference
      const children = renderChildren(reference.children, context)
      const definition = context.definitions.get(reference.identifier)
      if (!definition) return createElement(Fragment, { key }, ...children) // 理论上不会发生，见 RenderContext.definitions 注释
      const href = sanitizeUrl(definition.url)
      if (href === undefined) return createElement(Fragment, { key }, ...children)
      return renderIntrinsic(context, "a", { href, title: definition.title ?? undefined }, key, children)
    }
    case "imageReference": {
      const reference = node as ImageReference
      const definition = context.definitions.get(reference.identifier)
      if (!definition) return null
      const src = sanitizeUrl(definition.url)
      if (src === undefined) return null
      return renderIntrinsic(
        context,
        "img",
        { src, alt: reference.alt ?? "", title: definition.title ?? undefined },
        key,
      )
    }
    case "break":
      return renderIntrinsic(context, "br", {}, key)
    case "footnoteReference": {
      // 编号/引用点 id 都由 `collectFootnoteMetadata` 在渲染前对完整树
      // 独立收集好——按块缓存命中时会跳过这个 case，不能再依赖"渲染时
      // 顺手数第几次出现"这种副作用，见 RenderContext 里两个字段的注释。
      const reference = node as FootnoteReference
      const number = context.footnoteOrder.get(reference.identifier) ?? 0
      const refId = context.footnoteRefIdByNode.get(reference) ?? `fnref-${reference.identifier}`
      return renderIntrinsic(
        context,
        "sup",
        { id: refId },
        key,
        renderIntrinsic(context, "a", { href: `#fn-${reference.identifier}` }, "a", String(number)),
      )
    }
    case "footnoteDefinition":
      // 定义内容不在这里内联渲染——`renderFootnotesSection` 统一在文末
      // 渲染，元数据同样由 `collectFootnoteMetadata` 提前收集好。
      return null
    case "definition":
    case "yaml":
      return null
    default:
      return null
  }
}

function renderListItem(item: ListItem, list: List, context: RenderContext, index: number): ReactNode {
  const checked = item.checked
  const isTask = typeof checked === "boolean"
  const spread = list.spread ?? true
  const content = item.children.map((child, childIndex) => {
    // 紧凑列表（`spread: false`）项内的单个段落拆包成纯行内内容，不额外
    // 包一层 `<p>`——对齐现有 streamdown/GFM 渲染器的紧凑列表 DOM 结构。
    if (!spread && child.type === "paragraph") {
      return createElement(Fragment, { key: childIndex }, ...renderChildren(child.children, context))
    }
    return renderNode(child, context, childIndex)
  })
  return renderIntrinsic(
    context,
    "li",
    isTask ? { className: "task-list-item" } : {},
    index,
    isTask
      ? [
          createElement("input", {
            key: "checkbox",
            type: "checkbox",
            checked,
            readOnly: true,
            disabled: true,
          }),
          ...content,
        ]
      : content,
  )
}

function renderTableRow(
  row: TableRow,
  align: Table["align"],
  context: RenderContext,
  rowIndex: number,
  isHeader: boolean,
): ReactNode {
  return renderIntrinsic(
    context,
    "tr",
    {},
    rowIndex,
    row.children.map((cell, cellIndex) => renderTableCell(cell, align?.[cellIndex], context, cellIndex, isHeader)),
  )
}

function renderTableCell(
  cell: TableCell,
  align: NonNullable<Table["align"]>[number] | undefined,
  context: RenderContext,
  cellIndex: number,
  isHeader: boolean,
): ReactNode {
  const style = align ? { textAlign: align } : undefined
  return renderIntrinsic(
    context,
    isHeader ? "th" : "td",
    { style },
    cellIndex,
    renderChildren(cell.children, context),
  )
}

function renderCustomElement(
  node: CustomElementNode,
  context: RenderContext,
  key: string | number,
): ReactNode {
  const attributes = context.rawHtmlPlugins?.reduce(
    (accumulated, plugin) => plugin(node.tagName, accumulated),
    node.attributes,
  ) ?? node.attributes
  const Component = componentFor(context, node.tagName)
  if (!Component) {
    if (ownLookup(DEFAULT_ALLOWED_TAGS, node.tagName) !== undefined) {
      // `details`/`mark`/`sub`/`sup` 这些是白名单里的标准 HTML 标签，本身
      // 就有原生语义和默认样式（比如 details 的折叠）——没有调用方覆盖时
      // 应该按它自己的标签渲染，不是当成没有意义的裸包装丢掉；只有下面
      // 那种真正自造、浏览器不认识的标签名，才用"丢壳只留内容"这条默认
      // 安全策略。
      return renderIntrinsic(
        context,
        node.tagName,
        normalizeBooleanAttributes(attributes),
        key,
        renderChildren(node.children as RootContent[], context),
      )
    }
    // 没有声明渲染组件的自造自定义标签：不生成任何 DOM，只保留纯文本子
    // 内容，避免裸标签本身泄露到界面上。
    return createElement(Fragment, { key }, ...renderChildren(node.children as RootContent[], context))
  }
  return createElement(
    Component,
    { key, ...attributes },
    ...renderChildren(node.children as RootContent[], context),
  )
}

/** HTML5 里天生没有闭合标签、不可能有子内容的标签——白名单里符合这个
 * 条件的只有这几个。单个没配对上开始/结束标签的 `html` 节点，只有这类
 * 标签（或者作者显式写成自闭合形式，比如 `<sub/>`）才允许按"自闭合/空
 * 标签"渲染成真实元素；其余容器型标签（`details`/`summary`/`a`/`strong`
 * 这类正常应该有子内容和闭合标签的）单独出现且没找到配对的闭合标签时，
 * 说明闭合标签genuinely 还没到达或者永远不会到达，不能当成"空标签"直接
 * 渲染出一个空壳——`<details>\n\nbody` 这种写法如果提前渲染出空的
 * `<details></details>`，等真正的 `</details>` 后到达、配对成功后，
 * `body` 会突然从壳外面跳进壳里面，产生一次流式过程中不该有的结构跳变。
 * 保持转义成纯文本，等真正配对成功后再一次性、原样地渲染成最终结构。 */
const VOID_HTML_TAGS = new Set(["img", "br", "hr", "wbr"])

/** 单个 `html` 节点（没能跟同级的开始/结束标签配对成功）——自闭合/空标签
 * 在白名单里就直接渲染成真实元素；其余一律转义成纯文本，不生成任何
 * DOM，这是"不在白名单里的标签一律当纯文本转义输出"的默认安全策略。 */
function renderHtmlNode(node: Html, context: RenderContext, key: string | number): ReactNode {
  const parsed = parseSingleTag(node.value)
  const isVoidOrSelfClosing = parsed && (parsed.isSelfClosing || VOID_HTML_TAGS.has(parsed.tagName))
  if (parsed && !parsed.isClosing && isVoidOrSelfClosing && ownLookup(context.allowedTags, parsed.tagName)) {
    const attributes = filterAttributes(parsed.tagName, parsed.attributes, context.allowedTags)
    const withPlugins =
      context.rawHtmlPlugins?.reduce((accumulated, plugin) => plugin(parsed.tagName, accumulated), attributes) ??
      attributes
    return renderIntrinsic(context, parsed.tagName, normalizeBooleanAttributes(withPlugins), key)
  }
  return node.value
}

export function renderFootnotesSection(context: RenderContext): ReactNode {
  if (context.footnoteDefinitions.size === 0) return null
  // 按引用点第一次出现的顺序排列，跟 <ol> 天然的 1/2/3 编号对上；正文里
  // 没被引用过的孤立定义（理论上不该出现，但防御性地排到最后）。
  const entries = [...context.footnoteDefinitions.values()].sort((a, b) => {
    const orderA = context.footnoteOrder.get(a.identifier) ?? Number.MAX_SAFE_INTEGER
    const orderB = context.footnoteOrder.get(b.identifier) ?? Number.MAX_SAFE_INTEGER
    return orderA - orderB
  })
  return createElement(
    "section",
    { key: "footnotes", className: "footnotes" },
    createElement("hr", { key: "hr" }),
    createElement(
      "ol",
      { key: "list" },
      entries.map((definition) => {
        // 同一个脚注可能被引用不止一次，每一次引用都要有自己能跳回去的
        // 回链——只渲染一条的话，第二次及之后的引用点找不到路回到正文。
        const refIds = context.footnoteRefIds.get(definition.identifier) ?? [`fnref-${definition.identifier}`]
        return createElement(
          "li",
          { key: definition.identifier, id: `fn-${definition.identifier}` },
          ...renderChildren(definition.children, context),
          " ",
          ...refIds.map((refId, index) =>
            createElement(
              "a",
              { key: `backref-${refId}`, href: `#${refId}` },
              index === 0 ? "↩" : `↩${index + 1}`,
            ),
          ),
        )
      }),
    ),
  )
}

/**
 * 顶层块级渲染，带按块缓存——增量解析冻结的块在多次渲染之间保持同一个
 * 对象引用（见 `incremental.ts`），这里以对象引用做 key 缓存渲染结果，
 * 冻结块跨帧直接复用同一个 React 元素对象，React 的 fiber 协调在
 * props 引用相同时会跳过整棵子树的重新渲染——只解决了解析层的 O(N²)
 * 还不够，渲染层每帧都重新 build 一遍全部元素同样是长文档卡顿的来源。
 *
 * 只在顶层（`root.children`）做这一层缓存：块一旦冻结就是原子不可变单元，
 * 跟增量解析"冻结前缀"的粒度对齐；嵌套在块内部的子节点不需要单独缓存。
 */
export function renderMdastRoot(
  root: Root,
  context: RenderContext,
  blockCache?: WeakMap<object, ReactNode>,
  groupIdentityMap?: WeakMap<object, object>,
): ReactNode[] {
  const grouped = groupCustomTags(root.children, context)
  return grouped.map((node, index) => {
    const cacheKey: object = blockCacheKey(node, groupIdentityMap)
    if (blockCache) {
      const cached = blockCache.get(cacheKey)
      if (cached !== undefined) return cached
    }
    const rendered = renderNode(node, context, index)
    blockCache?.set(cacheKey, rendered)
    return rendered
  })
}

/** 分组出来的自定义标签（`blade-custom-element`）本身是 `groupCustomTags`
 * 每帧现造的新对象，不能直接拿它做缓存 key（永远 miss）；用它的第一个子
 * 块的对象引用做 key 倒是能跨帧稳定，但那个子块在"还没等到闭合标签、
 * 尚未被分组"的更早那几帧里，本来就以自己的身份当过顶层块的缓存 key——
 * 直接复用会撞上那次缓存下的、没有包在分组元素里的旧渲染结果，导致分组
 * 元素和它后面的其余子块被整个吞掉。这里额外做一层"第一个子块 -> 专属
 * 分组身份对象"的映射，分组渲染只用这个专属身份当 key，跟子块自己的
 * 身份互不相干，就不会撞上子块单独渲染时缓存下的旧结果。 */
function blockCacheKey(
  node: RootContent | CustomElementNode,
  groupIdentityMap?: WeakMap<object, object>,
): object {
  if (node.type !== "blade-custom-element") return node
  const anchor: object = node.children[0] ?? node
  if (!groupIdentityMap) return anchor
  let identity = groupIdentityMap.get(anchor)
  if (!identity) {
    identity = {}
    groupIdentityMap.set(anchor, identity)
  }
  return identity
}
