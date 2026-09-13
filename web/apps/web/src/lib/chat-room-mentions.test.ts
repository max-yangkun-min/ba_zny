/**
 * `@` 选人的输入框记账。
 *
 * 核心是最后一条：提及只能来自"从菜单里选过"，手打 `@名字` 不算。文本匹配在重名、
 * 改名、退群时都会错，而那种错在发出去之前没人看得见。
 */
import { describe, expect, it } from "vitest"

import {
  findMentionQuery,
  matchesMentionQuery,
  pruneMentions,
  type PickedMention,
} from "./chat-room-mentions"

const picked = (memberId: string, label: string): PickedMention => ({
  ref: { kind: "user", member_id: memberId },
  label,
})

describe("findMentionQuery", () => {
  it("行首的 @ 会触发", () => {
    expect(findMentionQuery("@张", 2)).toEqual({ start: 0, query: "张" })
  })

  it("空白之后的 @ 会触发", () => {
    expect(findMentionQuery("你好 @李", 5)).toEqual({ start: 3, query: "李" })
  })

  it("刚敲下 @ 时片段为空——此时应该看到全部成员", () => {
    expect(findMentionQuery("@", 1)).toEqual({ start: 0, query: "" })
  })

  it("邮箱里的 @ 不触发", () => {
    expect(findMentionQuery("someone@example.com", 19)).toBeNull()
  })

  it("片段里出现空格就结束", () => {
    expect(findMentionQuery("@张三 你看", 6)).toBeNull()
  })

  it("只看光标之前的内容", () => {
    // 光标停在 @ 之前，不该因为后面有 @ 就弹菜单
    expect(findMentionQuery("你好 @张三", 2)).toBeNull()
  })

  it("没有 @ 时不触发", () => {
    expect(findMentionQuery("普通一句话", 5)).toBeNull()
  })
})

describe("matchesMentionQuery", () => {
  it("空片段匹配所有人", () => {
    expect(matchesMentionQuery("张三", "")).toBe(true)
  })

  it("按子串匹配", () => {
    expect(matchesMentionQuery("小财助手", "财")).toBe(true)
    expect(matchesMentionQuery("小财助手", "法")).toBe(false)
  })

  it("英文名忽略大小写", () => {
    expect(matchesMentionQuery("Alice", "ali")).toBe(true)
  })
})

describe("pruneMentions", () => {
  it("名字还在文本里就保留", () => {
    expect(pruneMentions("@张三 看一下", [picked("rm_1", "张三")])).toEqual([
      { kind: "user", member_id: "rm_1" },
    ])
  })

  it("选完又把名字删掉的不发出去", () => {
    expect(pruneMentions("看一下", [picked("rm_1", "张三")])).toEqual([])
  })

  it("同一个人选两次只发一条", () => {
    const twice = [picked("rm_1", "张三"), picked("rm_1", "张三")]
    expect(pruneMentions("@张三 @张三", twice)).toHaveLength(1)
  })

  it("手打的 @名字 不产生提及", () => {
    // 提及必须是结构化标识；文本里写了名字但没从菜单选过，就不算。
    expect(pruneMentions("@张三 你看看", [])).toEqual([])
  })

  it("多个人各自保留", () => {
    const both = [picked("rm_1", "张三"), picked("rm_2", "李四")]
    expect(pruneMentions("@张三 @李四 都看下", both)).toHaveLength(2)
  })
})
