import { describe, expect, it } from "vitest"

import { splitMentionSegments } from "./chat-room-message-text"
import type { ChatRoomMention } from "./chat-rooms-api"

const mention = (name: string, removed = false): ChatRoomMention => ({
  kind: "agent",
  member_id: `rm_${name}`,
  display_name: name,
  removed,
})

describe("splitMentionSegments", () => {
  it("把提及切出来", () => {
    expect(
      splitMentionSegments("@裁判 请推进", [mention("裁判")]).map(
        ({ text, mention: m }) => ({ text, mention: m }),
      ),
    ).toEqual([
      { text: "@裁判", mention: mention("裁判") },
      { text: " 请推进" },
    ])
  })

  it("多处提及各自切开", () => {
    const segments = splitMentionSegments("@甲 和 @乙 一起", [
      mention("甲"),
      mention("乙"),
    ])
    expect(segments.filter((s) => s.mention).map((s) => s.text)).toEqual([
      "@甲",
      "@乙",
    ])
  })

  it("长名字优先，不会把「海军」留在正文里", () => {
    // 和服务端解析提及是同一条规则。
    const segments = splitMentionSegments("@日本海军 行动", [
      mention("日本"),
      mention("日本海军"),
    ])
    expect(segments[0].text).toBe("@日本海军")
    expect(segments[0].mention).toEqual(mention("日本海军"))
    expect(segments[1].text).toBe(" 行动")
    expect(segments[1].mention).toBeUndefined()
  })

  it("正文里没被结构化提及的 @ 不高亮", () => {
    // 服务端没把它当提及，界面染蓝会让人以为通知到了。
    expect(splitMentionSegments("@查无此人 在吗", []).map((s) => s.text)).toEqual([
      "@查无此人 在吗",
    ])
  })

  it("邮箱之类的 @ 原样留着", () => {
    expect(
      splitMentionSegments("写给 a@b.com", [mention("裁判")]).map((s) => s.text),
    ).toEqual(["写给 a@b.com"])
  })

  it("已退出成员的提及仍然切出来，由渲染侧决定怎么显示", () => {
    const gone = mention("老王", true)
    expect(splitMentionSegments("@老王 看下", [gone])[0].mention?.removed).toBe(true)
  })

  it("每个片段有唯一 key，渲染不用退回数组下标", () => {
    const keys = splitMentionSegments("@甲 和 @乙 一起", [
      mention("甲"),
      mention("乙"),
    ]).map((segment) => segment.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("空正文不产生片段", () => {
    expect(splitMentionSegments("", [mention("裁判")])).toEqual([])
  })
})
