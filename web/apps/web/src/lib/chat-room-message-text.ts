import type { ChatRoomMention } from "./chat-rooms-api"

export interface MessageSegment {
  key: string
  text: string
  mention?: ChatRoomMention
}

export function splitMentionSegments(
  text: string,
  mentions: readonly ChatRoomMention[],
): MessageSegment[] {
  const named = mentions.filter((m) => m.display_name)
  if (!text || named.length === 0) return text ? [{ key: "t0", text }] : []

  const byLength = [...named].sort(
    (a, b) => b.display_name.length - a.display_name.length,
  )
  const segments: MessageSegment[] = []
  let buffer = ""
  let index = 0

  const flush = (at: number) => {
    if (buffer) {
      segments.push({ key: `t${at - buffer.length}`, text: buffer })
      buffer = ""
    }
  }

  while (index < text.length) {
    if (text[index] === "@") {
      const hit = byLength.find((mention) =>
        text.startsWith(`@${mention.display_name}`, index),
      )
      if (hit) {
        flush(index)
        segments.push({
          key: `m${index}`,
          text: `@${hit.display_name}`,
          mention: hit,
        })
        index += hit.display_name.length + 1
        continue
      }
    }
    buffer += text[index]
    index += 1
  }
  flush(index)
  return segments
}
