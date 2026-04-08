import type {
  ChatMessage,
  FileContentPart,
  ImageUrlContentPart,
  MessageContent,
  MessageContentPart,
} from "../schemas/message"

const SYSTEM_REMINDER_PATTERN = /^<system-reminder>\s*[\s\S]*?\s*<\/system-reminder>$/i
const LEGACY_FORK_CONTEXT_MARKERS = [
  "父智能体在派生你之前已经完成了一些操作。",
  "可通过 `read_file` 读取。",
  "# 你的任务",
]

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

export function isLegacyForkContextText(text: string): boolean {
  const normalized = text.trim()
  return LEGACY_FORK_CONTEXT_MARKERS.every((marker) => normalized.includes(marker))
}

export function isHiddenInternalMessage(message: Pick<ChatMessage, "role" | "content">): boolean {
  if (message.role !== "user") return false
  const text = getTextContent(normalizeMessageContent(message.content))
  return isSystemReminderText(text) || isLegacyForkContextText(text)
}

export function buildMessageContent(
  text: string,
  attachments: Array<
    | { kind: "image"; data: string; name: string }
    | { kind: "file"; name: string; uploadedPath?: string; textContent?: string | null }
  >,
): MessageContent {
  if (attachments.length === 0) return text
  const parts: MessageContentPart[] = []
  const fileTextParts: MessageContentPart[] = []

  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      parts.push({
        type: "image_url" as const,
        image_url: { url: attachment.data },
      })
      continue
    }

    let fileText: string
    if (attachment.uploadedPath) {
      fileText = `[附件: ${attachment.name}] 已上传到工作区路径: ${attachment.uploadedPath}`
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
    fileTextParts.push({ type: "text" as const, text: fileText })
  }

  if (text.trim()) {
    parts.push({ type: "text" as const, text })
  }

  parts.push(...fileTextParts)

  if (parts.length === 1 && parts[0]?.type === "text") {
    return parts[0].text
  }

  return parts
}

export function contentPreview(content: MessageContent, maxLen = 80): string {
  const text = getTextContent(content).trim()
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

/**
 * Transform a skill mention into a natural language skill invocation.
 * Strips the `<skill>name</skill>` tag from the raw input and prepends the instruction.
 */
export function transformSlashCommand(skillName: string, rawInput: string): string {
  const prompt = rawInput.replace(`<skill>${skillName}</skill>`, "").trim()
  return prompt
    ? `请使用 ${skillName} skill 完成任务\n${prompt}`
    : `请使用 ${skillName} skill 完成任务`
}

const ATTACHMENT_TAG_RE = /\[附件:\s*([^\]]+)\](?:\s*已上传到工作区路径:\s*.+)?/g

export interface ParsedTextAttachment {
  name: string
}

/**
 * Extract `[附件: name]` tags from text parts and return the cleaned text
 * plus the list of file names found.  Each text part is matched individually
 * to avoid cross-part concatenation breaking the regex.
 */
export function extractTextAttachments(content: MessageContent): {
  cleanText: string
  attachments: ParsedTextAttachment[]
} {
  if (typeof content === "string") {
    const attachments: ParsedTextAttachment[] = []
    for (const match of content.matchAll(ATTACHMENT_TAG_RE)) {
      attachments.push({ name: match[1].trim() })
    }
    return { cleanText: content.replace(ATTACHMENT_TAG_RE, "").trim(), attachments }
  }

  const attachments: ParsedTextAttachment[] = []
  const cleanParts: string[] = []

  for (const part of content) {
    if (part.type !== "text") continue
    let hasAttachment = false
    for (const match of part.text.matchAll(ATTACHMENT_TAG_RE)) {
      attachments.push({ name: match[1].trim() })
      hasAttachment = true
    }
    if (hasAttachment) {
      const remaining = part.text.replace(ATTACHMENT_TAG_RE, "").trim()
      if (remaining) cleanParts.push(remaining)
    } else {
      cleanParts.push(part.text)
    }
  }

  return { cleanText: cleanParts.join("\n").trim(), attachments }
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
