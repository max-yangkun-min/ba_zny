import type {
  ChatMessage,
  FileContentPart,
  ImageUrlContentPart,
  MessageContent,
  MessageContentPart,
} from "./message"

const SYSTEM_REMINDER_PATTERN = /^<system-reminder>\s*[\s\S]*?\s*<\/system-reminder>$/i
const SYSTEM_NOTIFICATION_PATTERN =
  /^<system-notification>\s*[\s\S]*?\s*<\/system-notification>$/i
const LEGACY_FORK_CONTEXT_MARKERS = [
  "父智能体在派生你之前已经完成了一些操作。",
  "可通过 `read_file` 读取。",
  "# 你的任务",
]
const INTERNAL_CHAT_ERROR_PATTERNS = [
  /\b(?:ENOENT|EACCES|EPERM)\b/i,
  /\[(?:Errno -?\d+|WinError \d+)\]/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN)\b/i,
  /\b(?:Connection refused|Connection reset by peer|All connection attempts failed|getaddrinfo failed)\b/i,
  /(?:^|[\s("'`])\/(?:root|home|Users|tmp|var|opt|etc)\//,
  /[A-Za-z]:\\(?:Users|Windows|Program Files|AppData)\\/i,
  /(?:^|\n)Traceback \(most recent call last\):/,
  /(?:^|\n)\s*at\s+\S+(?:\s+\(|:\d+:\d+)/,
  /(?:^|\n)File "[^"]+", line \d+/,
]
const SAFE_CHAT_ERROR_PREFIXES = [
  "沙盒运行环境暂时不可用，请稍后重试。",
  "模型服务暂时不可用，请检查模型配置后重试。",
]
const GENERIC_CHAT_ERROR = "消息发送失败，请重试。"

/** Ordinary chat uses business copy; developer mode may retain diagnostics. */
export function chatErrorForDisplay(message: string, developer = false): string {
  const normalized = message.trim()
  if (!developer) {
    const safePrefix = SAFE_CHAT_ERROR_PREFIXES.find((prefix) => normalized.startsWith(prefix))
    if (safePrefix) return safePrefix
  }
  if (!developer && /no source matches this model/i.test(normalized)) {
    return "当前模型暂时不可用，请稍后重试或重新选择模型。"
  }
  if (!developer && INTERNAL_CHAT_ERROR_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return GENERIC_CHAT_ERROR
  }
  return normalized || GENERIC_CHAT_ERROR
}

export function normalizeMessageContent(content: unknown): MessageContent {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content as MessageContentPart[]
  return String(content ?? "")
}

export function getTextContent(content: MessageContent): string {
  if (typeof content === "string") return content
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
}

export function isSystemReminderText(text: string): boolean {
  return SYSTEM_REMINDER_PATTERN.test(text.trim())
}

function isSystemNotificationText(text: string): boolean {
  return SYSTEM_NOTIFICATION_PATTERN.test(text.trim())
}

export function isLegacyForkContextText(text: string): boolean {
  const normalized = text.trim()
  return LEGACY_FORK_CONTEXT_MARKERS.every((marker) => normalized.includes(marker))
}

/**
 * 平台自己写进去、不该露给用户的内部提示。
 *
 * 服务端的消息导航目录有一份同名同语义的 Python 实现
 * （`server/.../routes/sessions.py` 的 `_is_hidden_internal_message`）：客户端靠它决定
 * 渲染不渲染，服务端靠它决定进不进目录。改这里必须同时改那边，否则目录会列出没有对应
 * 行的死条目，或者把内部提示原文当标题露出去。
 */
export function isHiddenInternalMessage(
  message: Pick<ChatMessage, "role" | "content">,
  options: { includeLegacyForkContext?: boolean } = {},
): boolean {
  if (message.role !== "user") return false
  const text = getTextContent(normalizeMessageContent(message.content))
  return (
    isSystemReminderText(text) ||
    isSystemNotificationText(text) ||
    ((options.includeLegacyForkContext ?? true) && isLegacyForkContextText(text))
  )
}

export function buildMessageContent(
  text: string,
  attachments: Array<{
    kind: "file"
    name: string
    uploadedPath?: string
    textContent?: string | null
    mimeType?: string
  }>,
): MessageContent {
  if (attachments.length === 0) return text
  const textSegments: string[] = []

  if (text.trim()) {
    textSegments.push(text)
  }

  for (const attachment of attachments) {
    let fileText: string
    if (attachment.uploadedPath) {
      const displayName = attachment.uploadedPath.split("/").pop() || attachment.name
      fileText = `[附件: ${displayName}] 已上传到工作区路径: ${attachment.uploadedPath}`
    } else if (attachment.textContent) {
      const MAX_TEXT_CHARS = 100_000
      const content =
        attachment.textContent.length > MAX_TEXT_CHARS
          ? `${attachment.textContent.slice(0, MAX_TEXT_CHARS)}\n\n[内容已截断，原始共 ${attachment.textContent.length} 字符]`
          : attachment.textContent
      fileText = `[附件: ${attachment.name}]\n${content}`
    } else {
      fileText = `[附件: ${attachment.name}]`
    }
    textSegments.push(fileText)
  }

  return textSegments.join("\n\n")
}

export function contentPreview(content: MessageContent, maxLen = 80): string {
  const text = getTextContent(content).trim()
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

/** @deprecated 技能可用状态由运行时解析，发送身份请使用 SkillRef。 */
export interface SkillMentionAvailability {
  /** 本地已有（内置 / 技能目录 / 会话已加载），直接可用。 */
  local?: boolean
  /** Blade Hub 上该账号是否已安装。本地技能恒为 true。 */
  installed?: boolean
}

/** Serialize a skill marker as user text. Send its identity separately in refs. */
export function transformSlashCommand(
  skillName: string,
  rawInput: string,
  _availability: SkillMentionAvailability = {},
): string {
  return rawInput.replace(`<skill>${skillName}</skill>`, `@${skillName}`).trim()
}

// Run the marker parser only on Markdown prose. Fence lines take precedence over
// inline spans, and an unmatched inline backtick is ordinary text.
function mapMarkdownProse(text: string, map: (prose: string) => string): string {
  const mapInline = (prose: string) => prose.split(/(\r?\n[ \t]*\r?\n)/).map((paragraph) => {
    const runs = [...paragraph.matchAll(/`+/g)]
    const nextByLength = new Map<number, number>()
    const closingRuns = runs.map(() => -1)
    for (let i = runs.length - 1; i >= 0; i--) {
      const length = runs[i][0].length
      closingRuns[i] = nextByLength.get(length) ?? -1
      nextByLength.set(length, i)
    }

    let start = 0
    let result = ""
    for (let i = 0; i < runs.length; i++) {
      const open = runs[i]
      const close = runs[closingRuns[i]]
      if (!close) continue
      let escapeStart = open.index
      while (paragraph[escapeStart - 1] === "\\") escapeStart--
      if ((open.index - escapeStart) % 2) continue
      const end = close.index + close[0].length
      result += map(paragraph.slice(start, open.index)) + paragraph.slice(open.index, end)
      start = end
      i = closingRuns[i]
    }
    return result + map(paragraph.slice(start))
  }).join("")

  const fenceLines = /^(?: {0,3}>[ \t]?)* {0,3}(`{3,}|~{3,})([^\r\n]*)/gm
  let start = 0
  let opening: RegExpMatchArray | undefined
  let result = ""
  for (const match of text.matchAll(fenceLines)) {
    if (!opening) {
      if (match[1][0] === "`" && match[2].includes("`")) continue
      opening = match
    } else if (match[1][0] === opening[1][0] && match[1].length >= opening[1].length && !match[2].trim()) {
      const end = match.index + match[0].length
      result += mapInline(text.slice(start, opening.index)) + text.slice(opening.index, end)
      start = end
      opening = undefined
    }
  }
  if (opening) return result + mapInline(text.slice(start, opening.index)) + text.slice(opening.index)
  return result + mapInline(text.slice(start))
}

/** Read the skill markers used by both current and 2610 message senders. */
export function parseSkillMessage(
  text: string,
  refs: readonly import("./plugin-refs").SkillRef[] = [],
): { skills: { id: string; label?: string }[]; body: string } {
  const skills = new Map<string, { id: string; label?: string }>()
  const addSkill = (id: string, label?: string) => {
    if (id && (!skills.has(id) || label)) skills.set(id, { id, label })
  }
  for (const ref of refs) addSkill(ref.id, ref.label)

  let body = text
  const prefixes = [
    /^请使用 (.+?) skill 完成任务[ \t]*(?:\r?\n|$)/,
    /^请先运行 blade hub skill use (.+?) 加载技能(?:，然后完成任务：|，然后使用它完成任务)[ \t]*(?:\r?\n|$)/,
    /^该技能尚未安装。请先运行 blade hub skill install (.+?) 安装，再运行 blade hub skill use \1 加载(?:，然后完成任务：|，然后使用它完成任务)[ \t]*(?:\r?\n|$)/,
    /^blade hub skill use ([^\s]+)[ \t]*(?:\r?\n|$)/,
  ]
  for (;;) {
    const prefix = prefixes.map((pattern) => pattern.exec(body)).find(Boolean)
    if (!prefix) break
    addSkill(prefix[1].trim())
    body = body.slice(prefix[0].length)
  }
  if (!body.includes("<skill>") && (!refs.length || !body.includes("@"))) {
    return { skills: [...skills.values()], body }
  }

  // Keep matching across prose segments, consuming at most one mention per ref.
  const refsByLabel = new Map<string, string[]>()
  for (const { id, label } of refs) {
    for (const key of new Set([id, label])) {
      if (key) refsByLabel.set(key, [...(refsByLabel.get(key) ?? []), id])
    }
  }
  const alternatives = [...refsByLabel.keys()].sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const mentions = alternatives.length
    ? new RegExp(`(^|[\\s\\p{P}])@(${alternatives.join("|")})(?=$|[\\s\\p{P}])`, "gu")
    : null
  const consumed = new Set<string>()
  body = mapMarkdownProse(body, (prose) => {
    const clean = prose.replace(/<skill>([^<>\r\n]+)<\/skill>/g, (_, id: string) => {
      addSkill(id.trim())
      return ""
    })
    return mentions ? clean.replace(mentions, (match, prefix: string, label: string) => {
      const id = refsByLabel.get(label)?.find((id) => !consumed.has(id))
      if (!id) return match
      consumed.add(id)
      return prefix
    }) : clean
  })
  return { skills: [...skills.values()], body }
}

const ATTACHMENT_TAG_RE = /\[附件:\s*([^\]]+)\](?:[ \t]*已上传到工作区路径:[ \t]*([^\r\n]+))?/g
const CONTEXT_PART_RE = /^\[上下文:\s*([^\]]+)\]\n([\s\S]*)$/

export interface ParsedTextAttachment {
  name: string
  uploadedPath?: string
}

export interface ParsedTextContext {
  label: string
  content: string
}

/**
 * Extract `[附件: name]` and `[上下文: label]` tags from text parts and return
 * the cleaned text plus the collected attachment / context metadata. 每个 text
 * part 独立匹配，以避免跨 part 拼接打乱正则。
 */
export function extractTextAttachments(content: MessageContent): {
  cleanText: string
  attachments: ParsedTextAttachment[]
  contexts: ParsedTextContext[]
} {
  if (typeof content === "string") {
    const attachments: ParsedTextAttachment[] = []
    const contexts: ParsedTextContext[] = []
    const ctxMatch = CONTEXT_PART_RE.exec(content)
    let working = content
    if (ctxMatch) {
      contexts.push({ label: ctxMatch[1].trim(), content: ctxMatch[2].trim() })
      working = ""
    }
    for (const match of working.matchAll(ATTACHMENT_TAG_RE)) {
      attachments.push({
        name: match[1].trim(),
        uploadedPath: match[2]?.trim() || undefined,
      })
    }
    return {
      cleanText: working.replace(ATTACHMENT_TAG_RE, ""),
      attachments,
      contexts,
    }
  }

  const attachments: ParsedTextAttachment[] = []
  const contexts: ParsedTextContext[] = []
  const cleanParts: string[] = []

  for (const part of content) {
    if (part.type !== "text") continue

    const ctxMatch = CONTEXT_PART_RE.exec(part.text)
    if (ctxMatch) {
      contexts.push({ label: ctxMatch[1].trim(), content: ctxMatch[2].trim() })
      continue
    }

    let hasAttachment = false
    for (const match of part.text.matchAll(ATTACHMENT_TAG_RE)) {
      attachments.push({
        name: match[1].trim(),
        uploadedPath: match[2]?.trim() || undefined,
      })
      hasAttachment = true
    }
    if (hasAttachment) {
      const remaining = part.text.replace(ATTACHMENT_TAG_RE, "")
      if (remaining.trim()) cleanParts.push(remaining)
    } else {
      cleanParts.push(part.text)
    }
  }

  return { cleanText: cleanParts.join("\n"), attachments, contexts }
}

export function getImageParts(content: MessageContent): ImageUrlContentPart[] {
  if (typeof content === "string") return []
  return content.filter((part): part is ImageUrlContentPart => part.type === "image_url")
}

export function getFileParts(content: MessageContent): FileContentPart[] {
  if (typeof content === "string") return []
  return content.filter((part): part is FileContentPart => part.type === "file")
}

interface MessageGroup {
  root: ChatMessage | null
  childLoops: { loopName: string; messages: ChatMessage[] }[]
}

export function groupMessagesByLoop(messages: ChatMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = []
  let currentGroup: MessageGroup | null = null

  for (const msg of messages) {
    const loop = msg.loop_name ?? "root"

    if (loop === "root") {
      currentGroup = { root: msg, childLoops: [] }
      groups.push(currentGroup)
    } else {
      if (!currentGroup) {
        currentGroup = { root: null, childLoops: [] }
        groups.push(currentGroup)
      }
      const existingLoop = currentGroup.childLoops.find((l) => l.loopName === loop)
      if (existingLoop) {
        existingLoop.messages.push(msg)
      } else {
        currentGroup.childLoops.push({ loopName: loop, messages: [msg] })
      }
    }
  }

  return groups
}

/** A typed wake input stays internal for navigation, but has a visible notice. */
export function isBackgroundWakeMessage(message: Pick<ChatMessage, "blocks">): boolean {
  return message.blocks?.some((block) => {
    const content = block.content
    return block.type === "system_notification" && content !== null &&
      typeof content === "object" && "notification_type" in content &&
      content.notification_type === "bg:wakeup"
  }) ?? false
}
