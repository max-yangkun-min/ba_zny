/**
 * 把消息正文切成「普通文字」和「@某人」两种片段，好让后者高亮出来。
 *
 * 只高亮**结构化提及里真实存在的那些**：正文里随手写的 `@某个不存在的人` 服务端
 * 不会当成提及，界面上也就不该染成蓝色，否则看起来像是通知到了、其实没有。
 */
import type { ChatRoomMention } from "./chat-rooms-api"

export interface MessageSegment {
  /** 渲染用的稳定 key：同一条消息里位置唯一，不用退回数组下标。 */
  key: string
  text: string
  /** 有值表示这段是一处提及。 */
  mention?: ChatRoomMention
}

/**
 * 切分正文。
 *
 * 长名字优先，和服务端解析提及时是同一条规则——不然「@日本海军」会先命中一个叫
 * 「日本」的成员，把「海军」两个字留在普通文字里。
 */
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
