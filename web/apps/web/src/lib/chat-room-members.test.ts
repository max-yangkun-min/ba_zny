import { describe, expect, it } from "vitest"

import {
  canManageMember,
  canRemoveMember,
  memberSubtitle,
} from "./chat-room-members"

const OWNER = "u_alice"

const human = (ownerId: string) => ({ kind: "user" as const, owner_user_id: ownerId })
const agent = (ownerId: string) => ({ kind: "agent" as const, owner_user_id: ownerId })

describe("canManageMember", () => {
  it("房主能管所有人", () => {
    expect(canManageMember(human("u_bob"), OWNER, OWNER)).toBe(true)
    expect(canManageMember(agent("u_bob"), OWNER, OWNER)).toBe(true)
  })

  it("本人能管自己", () => {
    expect(canManageMember(human("u_bob"), "u_bob", OWNER)).toBe(true)
  })

  it("智能体的归属者能管它", () => {
    expect(canManageMember(agent("u_bob"), "u_bob", OWNER)).toBe(true)
  })

  it("别人管不了", () => {
    expect(canManageMember(human("u_bob"), "u_carol", OWNER)).toBe(false)
    expect(canManageMember(agent("u_bob"), "u_carol", OWNER)).toBe(false)
  })

  it("没登录什么都管不了", () => {
    expect(canManageMember(human("u_bob"), undefined, OWNER)).toBe(false)
  })
})

describe("canRemoveMember", () => {
  it("房主自己不能被移除——走了就没人能删这个空间了", () => {
    expect(canRemoveMember(human(OWNER), OWNER, OWNER)).toBe(false)
    expect(canRemoveMember(human(OWNER), "u_bob", OWNER)).toBe(false)
  })

  it("房主的智能体照样能被移除", () => {
    // 限制只针对房主本人那一行，不是他名下的一切。
    expect(canRemoveMember(agent(OWNER), OWNER, OWNER)).toBe(true)
  })

  it("其余按管理权限走", () => {
    expect(canRemoveMember(human("u_bob"), "u_bob", OWNER)).toBe(true)
    expect(canRemoveMember(human("u_bob"), "u_carol", OWNER)).toBe(false)
  })
})

describe("memberSubtitle", () => {
  it("智能体改过名时给出原名和归属", () => {
    expect(
      memberSubtitle({
        kind: "agent",
        display_name: "盯报销",
        source_name: "小财",
        owner_display_name: "张三",
      }),
    ).toBe("小财 · 张三 的")
  })

  it("智能体没改名时仍然显示原名", () => {
    // 恒定显示：不写原名的话，看名单的人分不清是"没改过"还是"这行漏渲染了"。
    expect(
      memberSubtitle({
        kind: "agent",
        display_name: "小财",
        source_name: "小财",
        owner_display_name: "张三",
      }),
    ).toBe("小财 · 张三 的")
  })

  it("人改过名时给出原名", () => {
    expect(
      memberSubtitle({
        kind: "user",
        display_name: "老王",
        source_name: "wangcongwu",
        owner_display_name: "wangcongwu",
      }),
    ).toBe("wangcongwu")
  })

  it("人没改名时仍然显示原名", () => {
    expect(
      memberSubtitle({
        kind: "user",
        display_name: "张三",
        source_name: "张三",
        owner_display_name: "张三",
      }),
    ).toBe("张三")
  })

  it("原名缺失时退回群内名，不留空", () => {
    // 老数据没有 source_name；留空会让那一行看起来缺了半截。
    expect(
      memberSubtitle({
        kind: "agent",
        display_name: "小财",
        source_name: "",
        owner_display_name: "张三",
      }),
    ).toBe("小财 · 张三 的")
  })
})
