import type { ContentBlock } from "../schemas/projection"
import type { ChatMessage } from "../schemas/message"
import { isRecord } from "./type-guards"

export function packEventNotification(source: unknown): ContentBlock | null {
  if (!isRecord(source) || typeof source.pack !== "string" || !source.pack ||
    typeof source.event_id !== "string" || !source.event_id || typeof source.title !== "string") return null
  return { type: "system_notification", content: {
    notification_type: "pack:event", status: "received", title: `来自『${source.title}』的事件`,
    detail: null, metadata: source,
  } }
}

export function packEventTitle(message: Pick<ChatMessage, "blocks">): string | null {
  for (const block of message.blocks ?? []) {
    if (block.type === "system_notification" && isRecord(block.content) &&
      block.content.notification_type === "pack:event" && typeof block.content.title === "string") return block.content.title
  }
  return null
}
