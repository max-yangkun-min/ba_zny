/**
 * 安全设计分两层，两层都要过（对齐需求 4）：
 *
 * 1. 标签/属性白名单——只有声明过的标签名和对应属性才会被当作"结构化标签"
 *    处理，其余原始 HTML 一律转义成文本。这一层解决"允许哪些自定义标签"。
 * 2. 协议黑名单（不受第 1 层白名单影响）——链接 href、图片 src 在渲染前
 *    统一检查协议，危险协议一律拒绝渲染成可交互元素。这一步在所有节点
 *    类型的链接/图片渲染路径上统一收口成这一个函数调用，不分散在各处
 *    判断，避免以后新增节点类型时漏掉。
 */

export type AllowedTags = Record<string, string[]>

/** 按标签名/属性名查一张"名字 -> 值"的表时，不能用 `obj[key]`/`key in obj`
 * 直接查——markdown 内容不可信，标签名可以是任意字符串，`constructor`/
 * `toString`/`hasOwnProperty` 这类名字会命中原型链继承来的属性而不是
 * "没有声明"，把一个函数/别的东西当成配置值用下去会直接崩溃整条消息的
 * 渲染。所有按标签名/组件名查白名单、查覆盖组件的地方都要经过这个函数。 */
export function ownLookup<T>(table: Record<string, T> | undefined, key: string): T | undefined {
  if (!table || !Object.hasOwn(table, key)) return undefined
  return table[key]
}

/**
 * 默认放行的标准 HTML 标签——AI 生成内容里常见的、语义上安全的行内标签，
 * 不需要调用方额外声明就可以直接渲染。调用方通过 `allowedTags` 声明的
 * 自定义标签（比如业务里的 `system-reminder`）在这个默认集合之上叠加，
 * 不覆盖。
 */
export const DEFAULT_ALLOWED_TAGS: AllowedTags = {
  img: ["src", "alt", "title", "width", "height"],
  br: [],
  hr: [],
  sub: [],
  sup: [],
  kbd: [],
  mark: [],
  del: [],
  ins: [],
  abbr: ["title"],
  small: [],
  s: [],
  u: [],
  wbr: [],
  details: ["open"],
  summary: [],
  // 这几个是模型偶尔会直接写原生 HTML（不是对应的 markdown 语法）表达的
  // 最常见行内标签——替换前 streamdown 走的是 rehype-sanitize 的默认
  // schema，本身就允许这些标准标签，不加回来的话原来能正常显示的
  // `<strong>加粗</strong>`/`<a href="...">链接</a>` 会整段退化成转义后
  // 的尖括号字面量文本。
  a: ["href", "title"],
  strong: [],
  em: [],
  b: [],
  i: [],
}

/** 按标签名逐个合并属性列表，不是整表浅拼接——调用方对某个标签重新声明
 * 属性列表（比如只是想给 `details` 多加一个属性）不应该把内置的那份
 * 属性列表整个挤掉（`{...DEFAULT_ALLOWED_TAGS, ...custom}` 会把 `details`
 * 内置的 `open` 属性丢掉），这跟"自定义声明是叠加在内置白名单之上"的
 * 文档承诺矛盾。 */
export function mergeAllowedTags(custom: AllowedTags | undefined): AllowedTags {
  if (!custom) return DEFAULT_ALLOWED_TAGS
  const merged: AllowedTags = { ...DEFAULT_ALLOWED_TAGS }
  for (const [tagName, attributes] of Object.entries(custom)) {
    const existing = ownLookup(DEFAULT_ALLOWED_TAGS, tagName)
    merged[tagName] = existing ? [...new Set([...existing, ...attributes])] : attributes
  }
  return merged
}

/** 会触发可交互跳转/加载的属性——协议黑名单只需要卡在这两个属性上。 */
const URL_ATTRIBUTES = new Set(["href", "src"])

/**
 * 协议黑名单：`javascript:`（含大小写、含空白/控制字符干扰的变体）一律
 * 拒绝。不在名单里的协议（http/https/mailto/tel/相对路径等）一律放行——
 * 调用方如果需要更严格的白名单式协议控制，用 `linkSafety` 扩展点自己叠加，
 * 这一层只兜底"绝对不能允许"的场景。
 */
export function isDangerousUrl(url: string): boolean {
  // 浏览器历史上会先剥离 ASCII 控制字符/空白再解析协议头（`java\tscript:`
  // 这类变体就是利用这一点绕过朴素的字符串匹配），这里先做同样的规范化
  // 再比较，不给这类变体留空子。
  const normalized = Array.from(url)
    .filter((char) => char.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase()
  return normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")
}

/** 对链接 href/图片 src 做协议检查；危险协议返回 `null`（调用方据此去掉该属性或整体降级成纯文本）。 */
export function sanitizeUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined
  return isDangerousUrl(url) ? undefined : url
}

export interface ParsedTag {
  tagName: string
  isClosing: boolean
  isSelfClosing: boolean
  attributes: Record<string, string>
}

/** 匹配"恰好一个"HTML 标签（开始/结束/自闭合），不含内部子节点——原始 HTML
 * 在 mdast 里就是这样的扁平文本片段。匹配不上（比如是注释、DOCTYPE、
 * 或者本身就不是完整单个标签的碎片）时调用方按纯文本转义处理，是最安全
 * 的默认值。 */
const SINGLE_TAG_RE = /^<(\/?)([a-zA-Z][\w-]*)((?:\s+[^<>]*)?)\s*(\/?)>$/
const ATTRIBUTE_RE = /([a-zA-Z_:][-\w:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

export function parseSingleTag(raw: string): ParsedTag | null {
  const match = SINGLE_TAG_RE.exec(raw.trim())
  if (!match) return null
  const [, closingSlash, tagName, attributesRaw, selfClosingSlash] = match
  const attributes: Record<string, string> = {}
  if (!closingSlash && attributesRaw) {
    ATTRIBUTE_RE.lastIndex = 0
    let attributeMatch = ATTRIBUTE_RE.exec(attributesRaw)
    while (attributeMatch !== null) {
      const [, name, doubleQuoted, singleQuoted, unquoted] = attributeMatch
      attributes[name.toLowerCase()] = doubleQuoted ?? singleQuoted ?? unquoted ?? ""
      attributeMatch = ATTRIBUTE_RE.exec(attributesRaw)
    }
  }
  return {
    tagName: tagName.toLowerCase(),
    isClosing: closingSlash === "/",
    isSelfClosing: selfClosingSlash === "/",
    attributes,
  }
}

/** HTML 里"只看有没有出现、不看具体值"的布尔属性——写 `<details open>`
 * 时解析出来的值是空字符串，直接原样当 React 的 `open` prop 用，React
 * 把空字符串当假值处理，元素会渲染成折叠状态，语义反了。只在真正渲染成
 * DOM 原生标签之前做这个归一化（`normalizeBooleanAttributes`），不在
 * `filterAttributes` 里做——`filterAttributes` 的输出还要经过
 * `rawHtmlPlugins`（公开类型是 `Record<string, string>`），提前把值变成
 * 布尔值会破坏这个约定好的插件签名。 */
const BOOLEAN_HTML_ATTRIBUTES = new Set([
  "open",
  "disabled",
  "checked",
  "required",
  "readonly",
  "selected",
  "hidden",
  "multiple",
  "reversed",
  "default",
  "loop",
  "controls",
  "muted",
  "autoplay",
  "autofocus",
])

export function normalizeBooleanAttributes(attributes: Record<string, string>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(attributes)) {
    normalized[name] = BOOLEAN_HTML_ATTRIBUTES.has(name) ? true : value
  }
  return normalized
}

/** 按标签的属性白名单过滤，同时对 `href`/`src` 额外做协议检查——两层
 * 检查在这一个函数里收口，不分散在各处判断。 */
export function filterAttributes(
  tagName: string,
  attributes: Record<string, string>,
  allowedTags: AllowedTags,
): Record<string, string> {
  const allowedAttributeNames = new Set((ownLookup(allowedTags, tagName) ?? []).map((name) => name.toLowerCase()))
  const filtered: Record<string, string> = {}
  for (const [name, value] of Object.entries(attributes)) {
    if (!allowedAttributeNames.has(name)) continue
    if (URL_ATTRIBUTES.has(name)) {
      const safeUrl = sanitizeUrl(value)
      if (safeUrl === undefined) continue
      filtered[name] = safeUrl
    } else {
      filtered[name] = value
    }
  }
  return filtered
}
