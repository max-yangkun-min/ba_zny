import { splitMentionSegments } from "@/lib/chat-room-message-text"
import type { ChatRoomMention } from "@/lib/chat-rooms-api"
import { useMemo } from "react"

/**
 * 消息正文，把 `@某人` 高亮出来。
 *
 * 只高亮**服务端认下来的那些提及**——正文里随手写的 `@不存在的人` 保持普通样式，
 * 不然看起来像通知到了、其实没有。已退出的成员用灰色：提及记录保留，但那个人
 * 已经不在了。
 */
export function MessageText({
  text,
  mentions,
}: {
  text: string
  mentions: ChatRoomMention[]
}) {
  const segments = useMemo(
    () => splitMentionSegments(text, mentions),
    [text, mentions],
  )
  return (
    <>
      {segments.map((segment) =>
        segment.mention ? (
          <span
            key={segment.key}
            className={
              segment.mention.removed
                ? "rounded bg-muted px-0.5 text-muted-foreground"
                : "rounded bg-blue-50 px-0.5 font-medium text-blue-600 dark:bg-blue-950/40 dark:text-blue-400"
            }
            title={segment.mention.removed ? "已退出这个协同空间" : undefined}
          >
            {segment.text}
          </span>
        ) : (
          <span key={segment.key}>{segment.text}</span>
        ),
      )}
    </>
  )
}
