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

/** `/` 选中的技能当前处于什么状态，决定智能体要不要先装、先加载。 */
export interface SkillMentionAvailability {
  /** 本地已有（内置 / 技能目录 / 会话已加载），直接可用。 */
  local?: boolean
  /** Blade Hub 上该账号是否已安装。本地技能恒为 true。 */
  installed?: boolean
}

/**
 * Transform a skill mention into a natural language skill invocation.
 * Strips the `<skill>name</skill>` tag from the raw input and prepends the instruction.
 *
 * Hub 技能装没装、加载没加载，用户不需要知道，但智能体需要——所以把状态翻译
 * 成它能直接照做的 CLI 步骤。不传 availability 时按本地技能处理，与旧行为一致。
 */
export function transformSlashCommand(
  skillName: string,
  rawInput: string,
  { local = true, installed = true }: SkillMentionAvailability = {},
): string {
  const prompt = rawInput.replace(`<skill>${skillName}</skill>`, "").trim()

  if (local) {
    return prompt
      ? `请使用 ${skillName} skill 完成任务\n${prompt}`
      : `请使用 ${skillName} skill 完成任务`
  }

  const steps = installed
    ? `请先运行 blade hub skill use ${skillName} 加载技能`
    : `该技能尚未安装。请先运行 blade hub skill install ${skillName} 安装，` +
      `再运行 blade hub skill use ${skillName} 加载`
  return prompt ? `${steps}，然后完成任务：\n${prompt}` : `${steps}，然后使用它完成任务`
}

const ATTACHMENT_TAG_RE = /\[附件:\s*([^\]]+)\](?:[ \t]*已上传到工作区路径:[ \t]*([^\r\n]+))?/g
// 来自 addContext 的 context 在发送时序列化为独立 text part：`[上下文: LABEL]\nCONTENT`
// 整块 part 匹配而非行内替换，避免破坏正文中可能出现的"[上下文:"字样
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
