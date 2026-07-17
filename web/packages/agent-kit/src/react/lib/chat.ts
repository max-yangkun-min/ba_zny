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
const PROJECT_BOOTSTRAP_PROMPT_PREFIXES = [
  "本项目刚刚创建。当前会话已使用 app-dev/default 角色启动",
  "本项目刚刚创建，已进入应用开发工作台",
  "项目已进入应用开发工作台。代码仓库会自动创建并完成初始化",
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

export function isProjectBootstrapPromptText(text: string): boolean {
  const normalized = text.trim()
  return PROJECT_BOOTSTRAP_PROMPT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

export function isHiddenInternalMessage(message: Pick<ChatMessage, "role" | "content">): boolean {
  if (message.role !== "user") return false
  const text = getTextContent(normalizeMessageContent(message.content))
  return (
    isSystemReminderText(text) ||
    isLegacyForkContextText(text) ||
    isProjectBootstrapPromptText(text)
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
