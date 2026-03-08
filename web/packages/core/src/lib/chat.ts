import type {
  ChatMessage,
  ImageUrlContentPart,
  MessageContent,
  MessageContentPart,
} from "../schemas/message"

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

export function buildMessageContent(text: string, imageUrls: string[]): MessageContent {
  if (imageUrls.length === 0) return text
  const parts: MessageContentPart[] = imageUrls.map((url) => ({
    type: "image_url" as const,
    image_url: { url },
  }))
  if (text.trim()) {
    parts.push({ type: "text" as const, text })
  }
  return parts
}

export function contentPreview(content: MessageContent, maxLen = 80): string {
  const text = getTextContent(content).trim()
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

export function getImageParts(content: MessageContent): ImageUrlContentPart[] {
  if (typeof content === "string") return []
  return content.filter((part): part is ImageUrlContentPart => part.type === "image_url")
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
