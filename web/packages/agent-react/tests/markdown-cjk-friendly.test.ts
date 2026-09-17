import { describe, expect, it } from "vitest"
import { parseMarkdown } from "../src/components/markdown/parse"

/**
 * 中文场景下最常见的加粗写法——闭合标记前后紧贴中文标点/汉字，两侧都
 * 不满足标准 CommonMark 的 flanking 判断，标准解析器会把整段渲染成
 * 字面量星号。真实回归：`这一回问的是：**武力凭什么兑现？**答案是` 这类
 * 文本在部署环境里被用户实测发现星号没有消失。换引擎前 streamdown 靠
 * `@streamdown/cjk`（内部是 micromark-extension-cjk-friendly）解决，
 * 新引擎必须带上同一个扩展，否则是从"迁移前能用"倒退成"迁移后不能用"。
 */
describe("parseMarkdown —— 中文标点紧贴加粗标记（CJK friendly）", () => {
  it("闭合标记前是中文标点、后面紧跟汉字，仍然正确解析成 strong", () => {
    const tree = parseMarkdown("这一回问的是：**武力凭什么兑现？**答案是：武力本身不是凭。")
    const paragraph = tree.children[0] as { children: Array<{ type: string }> }
    const strongNodes = paragraph.children.filter((node) => node.type === "strong")
    expect(strongNodes).toHaveLength(1)
    expect(paragraph.children.some((node) => node.type === "text" && "value" in node && (node as { value: string }).value.includes("*"))).toBe(false)
  })

  it("开标记前是中文标点、后面紧跟汉字，同样正确解析", () => {
    const tree = parseMarkdown("小结：**核心结论是这样的**，请留意。")
    const paragraph = tree.children[0] as { children: Array<{ type: string }> }
    expect(paragraph.children.filter((node) => node.type === "strong")).toHaveLength(1)
  })

  it("普通英文场景（两侧都是字母）不受影响，仍然正常解析", () => {
    const tree = parseMarkdown("This is **bold text** in English.")
    const paragraph = tree.children[0] as { children: Array<{ type: string }> }
    expect(paragraph.children.filter((node) => node.type === "strong")).toHaveLength(1)
  })

  it("两侧被空格包围的字面星号仍然不是强调符——确认引入的扩展没有放宽这条规则", () => {
    const tree = parseMarkdown("计算方式是 2 * 3，请核对。")
    const paragraph = tree.children[0] as { children: Array<{ type: string }> }
    expect(paragraph.children.some((node) => node.type === "emphasis" || node.type === "strong")).toBe(false)
  })
})
