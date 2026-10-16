import { describe, expect, it } from "vitest"

import {
  latestSeq,
  mergeMessages,
  type ChatRoomMessage,
} from "./chat-rooms-api"

function message(seq: number, text = `m${seq}`): ChatRoomMessage {
  return {
    id: `rmsg_${seq}`,
    room_id: "room_1",
    seq,
    author: {
      member_id: "rm_1",
      kind: "user",
      display_name: "张三",
      avatar_url: "",
      icon: "",
      owner_user_id: "u_1",
      removed: false,
    },
    text,
    mentions: [],
    attachments: [],
    in_reply_to_seq: null,
    created_at: "2026-09-01T00:00:00Z",
  }
}

describe("mergeMessages", () => {
  it("按 seq 升序合并", () => {
    const merged = mergeMessages([message(1)], [message(3), message(2)])

    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3])
  })

  it("重复的 seq 只保留一条", () => {
    const merged = mergeMessages([message(1), message(2)], [message(2), message(3)])

    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3])
  })

  it("同一个 seq 以后到的为准", () => {
    const merged = mergeMessages([message(1, "旧")], [message(1, "新")])

    expect(merged.map((m) => m.text)).toEqual(["新"])
  })

  it("空的增量不改变已有内容", () => {
    const existing = [message(1), message(2)]

    expect(mergeMessages(existing, [])).toBe(existing)
  })

  it("乱序到达也能排好", () => {
    const merged = mergeMessages([], [message(5), message(1), message(3)])

    expect(merged.map((m) => m.seq)).toEqual([1, 3, 5])
  })

  it("填补空档而不是覆盖两端", () => {
    const merged = mergeMessages([message(1), message(5)], [message(2), message(3), message(4)])

    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5])
  })
})

describe("latestSeq", () => {
  it("空列表是 0——第一次拉取用 after=0 才能拿到全部", () => {
    expect(latestSeq([])).toBe(0)
  })

  it("返回最大 seq", () => {
    expect(latestSeq([message(1), message(2), message(7)])).toBe(7)
  })
})
