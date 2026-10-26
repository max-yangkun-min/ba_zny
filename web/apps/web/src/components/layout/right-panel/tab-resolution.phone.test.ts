import { describe, expect, it } from "vitest"
import type { FileAreaTab } from "@/components/layout/FileAreaTabBar"
import {
  buildPlainFileAreaTabs,
  resolveActivePlainFileAreaTab,
} from "@/components/layout/right-panel/tab-resolution"

/**
 * 手机页签的判定与浏览器页签同形：只在"本会话启用了手机"时出现，并且只在
 * 用户在这个会话里真的切过去之后才保留选中态。这两条都会被"切到另一个没有
 * 手机的会话"这种真实操作验证到。
 */
describe("手机页签", () => {
  const base = { hasPlan: false, hasBrowserMirror: false }

  it("没有手机时不出页签", () => {
    expect(buildPlainFileAreaTabs(base)).not.toContain("phone")
  })

  it("启用手机后页签出现在浏览器后面、看板前面", () => {
    const tabs = buildPlainFileAreaTabs({
      hasPlan: false,
      hasBrowserMirror: true,
      hasPhonePreview: true,
      hasTaskBoard: true,
    })
    expect(tabs).toEqual<FileAreaTab[]>(["preview", "code", "browser", "phone", "board"])
  })

  it("手机页签只在用户真的切过去之后才保留选中", () => {
    const shared = {
      hasPlan: false,
      hasPhonePreview: true,
      planTabActive: false,
      filePreviewMode: "preview" as const,
    }
    expect(
      resolveActivePlainFileAreaTab({
        ...shared,
        storeTab: "phone",
        hasBrowserMirror: false,
        browserSelectedInSession: false,
        phoneSelectedInSession: true,
      }),
    ).toBe("phone")

    // store 记着 phone，但这次会话没选过——回到预览，而不是让新会话也跟着去
    // 一个它可能根本没有手机的面板。
    expect(
      resolveActivePlainFileAreaTab({
        ...shared,
        storeTab: "phone",
        hasBrowserMirror: false,
        browserSelectedInSession: false,
        phoneSelectedInSession: false,
      }),
    ).toBe("preview")
  })

  it("手机页签不可用时不会选中", () => {
    expect(
      resolveActivePlainFileAreaTab({
        storeTab: "phone",
        hasBrowserMirror: false,
        browserSelectedInSession: false,
        hasPhonePreview: false,
        phoneSelectedInSession: true,
        hasPlan: false,
        planTabActive: false,
        filePreviewMode: "preview",
      }),
    ).toBe("preview")
  })
})
