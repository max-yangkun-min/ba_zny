import { locateHtmlElementSource, type HtmlSourceLocation } from "./html-source-locator"

export interface HtmlElementSelectionRaw {
  tag: string
  componentName?: string
  selectionMode?: "single" | "group"
  groupLabel?: string
  groupCount?: number
  groupItems?: HtmlElementSelectionGroupItem[]
  visibleText?: string
  accessibleName?: string
  role?: string
  attributes?: Record<string, string>
  selectors?: HtmlElementSelector[]
  domPath?: string
  rect?: HtmlElementRect
  style?: Record<string, string>
  surroundings?: HtmlElementSurroundings
  viewport?: { width: number; height: number; devicePixelRatio: number }
  screenshotDataUrl?: string
  screenshotStatus?: "included" | "failed"
  screenshotError?: string
}

export interface HtmlElementSelectionGroupItem {
  label?: string
  tag: string
  role?: string
  visibleText?: string
  accessibleName?: string
  selectors?: HtmlElementSelector[]
  domPath?: string
  rect?: HtmlElementRect
}

export interface HtmlElementSelector {
  kind: string
  value: string
  confidence: "high" | "medium" | "low"
}

export interface HtmlElementRect {
  x: number
  y: number
  width: number
  height: number
}

export interface HtmlElementSurroundings {
  parentSummary?: string
  childrenSummary?: string[]
  previousSiblings?: string[]
  nextSiblings?: string[]
}

export interface HtmlElementSelectionContext {
  schema: "blade.html_element_selection.v1"
  selected_at: string
  source_kind: "html_file" | "running_page"
  file: {
    path: string
    name: string
    language: "html" | "jsx" | "tsx"
    content_hash: string
  }
  preview: {
    mode: "render" | "running_page"
    title?: string
    url?: string
    viewport: { width: number; height: number; device_pixel_ratio: number }
  }
  element: {
    label: string
    tag: string
    role?: string
    accessible_name?: string
    visible_text?: string
    attributes: Record<string, string>
    selectors: HtmlElementSelector[]
    dom_path?: string
    rect?: HtmlElementRect
    style: Record<string, string>
  }
  group?: {
    label: string
    count: number
    items: Array<{
      label?: string
      tag: string
      role?: string
      accessible_name?: string
      visible_text?: string
      selectors: HtmlElementSelector[]
      dom_path?: string
      rect?: HtmlElementRect
    }>
  }
  source: {
    snippet?: string
    start_line?: number
    end_line?: number
    start_column?: number
    end_column?: number
    search_anchors: string[]
    locator_confidence: "high" | "medium" | "low"
    reason: string
  }
  surroundings: {
    parent_summary?: string
    children_summary?: string[]
    previous_siblings?: string[]
    next_siblings?: string[]
  }
  screenshot?: {
    included: boolean
    note: string
    reason?: string
  }
  limits: {
    truncated: boolean
    omitted_sensitive_fields: string[]
  }
}

export interface BuildHtmlElementSelectionInput {
  filePath: string
  fileName?: string
  title?: string
  html?: string
  sourceKind?: "html_file" | "running_page"
  pageUrl?: string
  selection: HtmlElementSelectionRaw
  sourceLocation?: {
    path: string
    line: number
    column?: number
    snippet: string
  }
  selectedAt?: string
}

export interface PendingHtmlElementContext {
  label: string
  content: string
  context: HtmlElementSelectionContext
  imageUrl?: string
}

const VALUE_LIMIT = 240
const TEXT_LIMIT = 500
const STYLE_KEYS = new Set([
  "display",
  "position",
  "color",
  "backgroundColor",
  "fontSize",
  "fontWeight",
  "margin",
  "padding",
])
const SENSITIVE_NAME_RE = /(password|passwd|token|secret|authorization|api[-_]?key|cookie)/i
const URL_ATTRS = new Set(["href", "src", "action"])
const USER_VALUE_ATTRS = new Set(["value"])

function truncate(value: string, limit: number, limits: { truncated: boolean }): string {
  if (value.length <= limit) return value
  limits.truncated = true
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

function stripQueryAndHash(value: string) {
  try {
    const url = new URL(value, "http://blade.local")
    if (url.protocol === "http:" && url.host === "blade.local" && value.startsWith("/")) {
      return url.pathname
    }
    url.search = ""
    url.hash = ""
    return url.toString()
  } catch {
    return value.split(/[?#]/, 1)[0]
  }
}

function sanitizeAttributes(
  attributes: Record<string, string>,
  limits: { truncated: boolean; omittedSensitiveFields: string[] },
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, rawValue] of Object.entries(attributes)) {
    const normalizedKey = key.trim()
    if (!normalizedKey) continue
    if (SENSITIVE_NAME_RE.test(normalizedKey) || USER_VALUE_ATTRS.has(normalizedKey.toLowerCase())) {
      result[normalizedKey] = "[已脱敏]"
      limits.omittedSensitiveFields.push(normalizedKey)
      continue
    }
    const normalizedValue = URL_ATTRS.has(normalizedKey.toLowerCase())
      ? stripQueryAndHash(rawValue)
      : rawValue
    result[normalizedKey] = truncate(normalizedValue, VALUE_LIMIT, limits)
  }
  return result
}

function sanitizeStyle(style: Record<string, string>, limits: { truncated: boolean }) {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(style)) {
    if (!STYLE_KEYS.has(key)) continue
    const normalizedKey = key.replace(/[A-Z]/g, (match) => `_${match.toLowerCase()}`)
    result[normalizedKey] = truncate(String(value), 80, limits)
  }
  return result
}

function limitList(values: string[] | undefined, limits: { truncated: boolean }) {
  if (!values?.length) return undefined
  if (values.length > 5) limits.truncated = true
  return values.slice(0, 5).map((item) => truncate(item, 160, limits))
}

function fileNameFromPath(filePath: string, fallback?: string) {
  return fallback?.trim() || filePath.split("/").pop() || filePath || "未命名 HTML"
}

function elementKindLabel(selection: HtmlElementSelectionRaw) {
  const tag = selection.tag.toLowerCase()
  const role = selection.role?.toLowerCase()
  if (role === "button" || tag === "button") return "按钮"
  if (role === "link" || tag === "a") return "链接"
  if (role === "textbox" || tag === "input" || tag === "textarea") return "输入框"
  if (tag === "img") return "图片"
  if (tag === "table") return "表格"
  if (tag === "tr") return "表格行"
  if (tag === "td" || tag === "th") return "单元格"
  if (/^h[1-6]$/.test(tag)) return "标题"
  if (tag === "section" || tag === "article" || tag === "div") return "区域"
  return "内容"
}

function humanElementLabel(selection: HtmlElementSelectionRaw) {
  if (selection.componentName?.trim()) return `组件「${selection.componentName.trim()}」`
  const kind = elementKindLabel(selection)
  const text = (selection.accessibleName || selection.visibleText || "").replace(/\s+/g, " ").trim()
  return text ? `${kind}「${text.slice(0, 24)}${text.length > 24 ? "…" : ""}」` : `${kind}<${selection.tag}>`
}

function stableSelectorsFromAttributes(attributes: Record<string, string>): HtmlElementSelector[] {
  const selectors: HtmlElementSelector[] = []
  const add = (kind: string, value: string, confidence: "high" | "medium" | "low") => {
    if (value && !selectors.some((item) => item.kind === kind && item.value === value)) {
      selectors.push({ kind, value, confidence })
    }
  }
  add("data-blade-id", attributes["data-blade-id"], "high")
  add("data-testid", attributes["data-testid"] || attributes["data-cy"], "high")
  add("id", attributes.id, "high")
  add("aria", attributes["aria-label"], "medium")
  return selectors
}

function mergeSelectors(selection: HtmlElementSelectionRaw, attributes: Record<string, string>) {
  const selectors = [...stableSelectorsFromAttributes(attributes), ...(selection.selectors ?? [])]
  const seen = new Set<string>()
  return selectors.filter((selector) => {
    if (!selector.value) return false
    const key = `${selector.kind}:${selector.value}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function sanitizeGroupItems(
  selection: HtmlElementSelectionRaw,
  limits: { truncated: boolean },
) {
  const items = selection.groupItems ?? []
  if (!items.length) return undefined
  if (items.length > 12) limits.truncated = true
  return items.slice(0, 12).map((item) => {
    const label = item.label ? truncate(item.label.replace(/\s+/g, " ").trim(), 120, limits) : undefined
    const visibleText = item.visibleText
      ? truncate(item.visibleText.replace(/\s+/g, " ").trim(), 240, limits)
      : undefined
    const accessibleName = item.accessibleName
      ? truncate(item.accessibleName.replace(/\s+/g, " ").trim(), 160, limits)
      : undefined
    return {
      label,
      tag: item.tag.toLowerCase(),
      role: item.role,
      accessible_name: accessibleName,
      visible_text: visibleText,
      selectors: item.selectors ?? [],
      dom_path: item.domPath,
      rect: item.rect,
    }
  })
}

function simpleContentHash(content: string): string {
  let hash = 2166136261
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

function sourceToContext(source: HtmlSourceLocation) {
  return {
    snippet: source.snippet,
    start_line: source.startLine,
    end_line: source.endLine,
    start_column: source.startColumn,
    end_column: source.endColumn,
    search_anchors: source.searchAnchors,
    locator_confidence: source.locatorConfidence,
    reason: source.reason,
  }
}

function contextMarkdown(context: HtmlElementSelectionContext) {
  const source = context.source
  const rect = context.element.rect
  const rectText = rect
    ? `x=${Math.round(rect.x)}, y=${Math.round(rect.y)}, w=${Math.round(rect.width)}, h=${Math.round(rect.height)}`
    : "未知"
  const isRunningPage = context.source_kind === "running_page"
  const selectors = context.element.selectors.length
    ? context.element.selectors
        .map((selector, index) => `${index + 1}. ${selector.kind}="${selector.value}"（${selector.confidence}）`)
        .join("\n")
    : "无稳定选择器；请结合源片段和搜索锚点定位。"
  const anchors = source.search_anchors.length
    ? source.search_anchors.map((anchor) => `- ${anchor}`).join("\n")
    : "- 无"
  const sourceSnippet = source.snippet?.trim()
    ? `\n\n## 源码片段\n\`\`\`${context.file.language}\n${source.snippet.trim()}\n\`\`\``
    : ""
  const groupText = context.group
    ? `\n\n## 组合选区\n用户框选的是一组界面内容，不是单个孤立元素。请把这些内容作为同一个调整范围处理。\n${context.group.items
        .map((item, index) => {
          const name = item.visible_text || item.accessible_name || item.label || item.tag
          const rect = item.rect
            ? ` x=${Math.round(item.rect.x)}, y=${Math.round(item.rect.y)}, w=${Math.round(item.rect.width)}, h=${Math.round(item.rect.height)}`
            : ""
          return `${index + 1}. ${item.tag}${item.role ? ` role=${item.role}` : ""}：${name}${rect}`
        })
        .join("\n")}`
    : ""
  const targetLine = isRunningPage
    ? context.file.language === "html"
      ? `- 页面：\`${context.preview.url || context.file.path}\``
      : `- 源文件：\`${context.file.path}\`\n- 页面：\`${context.preview.url || "未知"}\``
    : `- 文件：\`${context.file.path}\``
  const sourceHint = isRunningPage
    ? context.file.language === "html"
      ? "这是用户在右侧预览中选中的运行页面内容。请根据页面 URL 和选择器在前端源码中定位；不要要求用户提供 data 属性。"
      : "这是用户在右侧预览中选中的 React 组件，源码位置已通过当前会话工作区校验。请优先从该位置开始修改。"
    : "这是用户在右侧 HTML 预览中选中的界面内容。请优先编辑指定文件，并用源 HTML 片段、稳定标记和可见文字定位，不要依赖截图猜测。"
  const screenshotNote = context.screenshot
    ? context.screenshot.included
      ? "\n\n## 选中区域截图\n已随本条消息附加为图片。若当前模型不支持图片输入，请直接忽略截图并使用上面的文本上下文。"
      : `\n\n## 选中区域截图\n截图生成失败${context.screenshot.reason ? `（${context.screenshot.reason}）` : ""}，本条消息仅包含文本上下文。`
    : ""
  const surroundings = [
    context.surroundings.parent_summary ? `- 父级：${context.surroundings.parent_summary}` : null,
    ...(context.surroundings.previous_siblings ?? []).map((item) => `- 前一个元素：${item}`),
    ...(context.surroundings.next_siblings ?? []).map((item) => `- 后一个元素：${item}`),
  ].filter(Boolean)

  return `${sourceHint}

## 用户选中
${targetLine}
- 元素：${context.element.label}
- 位置：${rectText}
- 源定位：${source.locator_confidence}（${source.reason}）

## 稳定定位候选
${selectors}

## 搜索锚点
${anchors}${sourceSnippet}${groupText}${screenshotNote}

## 周边内容
${surroundings.length ? surroundings.join("\n") : "- 无可用周边摘要"}

## 原始结构化数据
\`\`\`json
${JSON.stringify(context, null, 2)}
\`\`\``
}

export function buildHtmlElementSelectionContext(
  input: BuildHtmlElementSelectionInput,
): PendingHtmlElementContext {
  const limits = { truncated: false, omittedSensitiveFields: [] as string[] }
  const rawAttributes = input.selection.attributes ?? {}
  const attributes = sanitizeAttributes(rawAttributes, {
    get truncated() {
      return limits.truncated
    },
    set truncated(value: boolean) {
      limits.truncated = value
    },
    omittedSensitiveFields: limits.omittedSensitiveFields,
  })
  const visibleText = input.selection.visibleText
    ? truncate(input.selection.visibleText.replace(/\s+/g, " ").trim(), TEXT_LIMIT, limits)
    : undefined
  const accessibleName = input.selection.accessibleName
    ? truncate(input.selection.accessibleName.replace(/\s+/g, " ").trim(), TEXT_LIMIT, limits)
    : undefined
  const html = input.html ?? ""
  const sourceKind = input.sourceKind ?? "html_file"
  const source = html
    ? locateHtmlElementSource(html, {
        tag: input.selection.tag,
        attributes,
        visibleText: visibleText || accessibleName,
      })
    : {
        searchAnchors: visibleText ? [`text="${visibleText}"`] : [],
        locatorConfidence: "low" as const,
        reason: sourceKind === "running_page"
          ? "运行页面未提供源 HTML，需结合前端源码和路由人工核对"
          : "未提供源 HTML，需结合文件内容人工核对",
      }
  const verifiedSource = input.sourceLocation
    ? {
        snippet: input.sourceLocation.snippet,
        startLine: input.sourceLocation.line,
        endLine: input.sourceLocation.line,
        startColumn: input.sourceLocation.column,
        endColumn: input.sourceLocation.column,
        searchAnchors: [`${input.sourceLocation.path}:${input.sourceLocation.line}`],
        locatorConfidence: "high" as const,
        reason: "由组件运行时提供并经当前会话工作区文件校验",
      }
    : source
  const viewport = input.selection.viewport ?? {
    width: 0,
    height: 0,
    devicePixelRatio: 1,
  }
  const groupItems = sanitizeGroupItems(input.selection, limits)
  const groupLabel =
    input.selection.selectionMode === "group"
      ? input.selection.groupLabel ||
        `组合选区（${input.selection.groupCount || groupItems?.length || 0} 个内容）`
      : undefined
  const elementLabel = groupLabel
    ? `组合区域「${groupLabel}」`
    : humanElementLabel({ ...input.selection, visibleText, accessibleName })
  const context: HtmlElementSelectionContext = {
    schema: "blade.html_element_selection.v1",
    selected_at: input.selectedAt ?? new Date().toISOString(),
    source_kind: sourceKind,
    file: {
      path: input.filePath,
      name: fileNameFromPath(input.filePath, input.fileName),
      language: input.sourceLocation?.path.toLowerCase().endsWith(".tsx") ? "tsx"
        : input.sourceLocation?.path.toLowerCase().endsWith(".jsx") ? "jsx"
          : "html",
      content_hash: simpleContentHash(html || input.pageUrl || input.filePath),
    },
    preview: {
      mode: sourceKind === "running_page" ? "running_page" : "render",
      title: input.title,
      url: input.pageUrl,
      viewport: {
        width: viewport.width,
        height: viewport.height,
        device_pixel_ratio: viewport.devicePixelRatio,
      },
    },
    element: {
      label: elementLabel,
      tag: input.selection.tag.toLowerCase(),
      role: input.selection.role,
      accessible_name: accessibleName,
      visible_text: visibleText,
      attributes,
      selectors: mergeSelectors(input.selection, attributes),
      dom_path: input.selection.domPath,
      rect: input.selection.rect,
      style: sanitizeStyle(input.selection.style ?? {}, limits),
    },
    group: groupItems?.length
      ? {
          label: groupLabel || `组合选区（${groupItems.length} 个内容）`,
          count: input.selection.groupCount || groupItems.length,
          items: groupItems,
        }
      : undefined,
    source: sourceToContext(verifiedSource),
    screenshot: input.selection.screenshotDataUrl
      ? {
          included: true,
          note: "已附加选中元素截图；非多模态模型会自动忽略图片，请优先使用文本上下文。",
        }
      : input.selection.screenshotStatus === "failed"
        ? {
            included: false,
            note: "截图生成失败；已保留文本上下文供模型定位。",
            reason: input.selection.screenshotError,
          }
        : undefined,
    surroundings: {
      parent_summary: input.selection.surroundings?.parentSummary,
      children_summary: limitList(input.selection.surroundings?.childrenSummary, limits),
      previous_siblings: limitList(input.selection.surroundings?.previousSiblings, limits),
      next_siblings: limitList(input.selection.surroundings?.nextSiblings, limits),
    },
    limits: {
      truncated: limits.truncated || Boolean(verifiedSource.snippet?.endsWith("…")),
      omitted_sensitive_fields: limits.omittedSensitiveFields,
    },
  }

  return {
    label: `HTML 选中项：${context.element.label}`,
    content: contextMarkdown(context),
    context,
    imageUrl: input.selection.screenshotDataUrl,
  }
}
