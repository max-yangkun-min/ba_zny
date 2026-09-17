import { describe, expect, it } from "vitest"
import { hasFoldedRegExpDetection, keepRegExpFeatureDetection } from "./keep-regexp-feature-detection"

describe("keepRegExpFeatureDetection", () => {
  it("把 try 块里的探测改成打包器无法折叠的形式", () => {
    const source = 'const v=(()=>{try{new RegExp("","v")}catch{return!1}return!0})()'
    expect(keepRegExpFeatureDetection(source)).toBe(
      'const v=(()=>{try{new globalThis.RegExp("","v")}catch{return!1}return!0})()',
    )
  })

  it("未压缩的写法同样命中", () => {
    const source = 'try {\n  new RegExp("(?i:)");\n} catch {\n  return false;\n}'
    expect(keepRegExpFeatureDetection(source)).toContain('new globalThis.RegExp("(?i:)")')
  })

  it("不碰 try 块之外的 RegExp 构造", () => {
    expect(keepRegExpFeatureDetection('const r = new RegExp(pattern, "u")')).toBeNull()
  })
})

describe("hasFoldedRegExpDetection", () => {
  it("认出被折叠成常量的探测结果", () => {
    expect(hasFoldedRegExpDetection("q={flagGroups:!0,unicodeSets:!0}")).toBe(true)
    expect(hasFoldedRegExpDetection("const envFlags = { unicodeSets: true }")).toBe(true)
  })

  it("探测仍在运行时执行时不误报", () => {
    expect(
      hasFoldedRegExpDetection("unicodeSets:(()=>{try{new globalThis.RegExp(`[[]]`,`v`)}catch{return!1}return!0})()"),
    ).toBe(false)
    expect(hasFoldedRegExpDetection("interface Flags { readonly unicodeSets: boolean }")).toBe(false)
  })
})
