import { describe, expect, it } from "vitest"
import { createParseCache, incrementalParse } from "../src/components/markdown/incremental"

/**
 * `hasDefinition` 一旦为 true 就永久放弃增量路径、退化成每帧整篇 O(N)
 * 重新解析——这是这个渲染器最核心的性能优化，一旦被误判就会在代码密集
 * 型回答上悄悄失效，不会报错，只会变慢。回归用例：`[ref]: /example`
 * 这种形状的文本如果出现在围栏代码块内部（教学示例，本身就是个 markdown
 * 渲染器项目，这种示例并不罕见），不应该被当成真的定义语法。
 */
describe("incrementalParse —— 定义语法检测跳过围栏代码块内部", () => {
  it("围栏代码块内部的 [ref]: 形状文本不会误判成定义语法", () => {
    const cache = createParseCache()
    const codeBlock = "下面是一个例子：\n\n```markdown\n[ref]: /example\n```\n\n第二段。\n\n第三段。"
    const result = incrementalParse(cache, codeBlock)
    expect(result.cache.hasDefinition).toBe(false)
  })

  it("真正在代码块外部的定义语法仍然能正确识别", () => {
    const cache = createParseCache()
    const withRealDefinition = "正文引用一个[链接][ref]。\n\n[ref]: /real-target\n\n第二段。\n\n第三段。"
    const result = incrementalParse(cache, withRealDefinition)
    expect(result.cache.hasDefinition).toBe(true)
  })

  it("增量追加场景下，代码块内部的定义语法形状文本同样不会误判——跨帧持续追加，验证围栏状态正确跨帧保留", () => {
    let cache = createParseCache()
    const chunks = [
      "先看代码：\n\n```yaml\n",
      "[ref]: /example\n",
      "other: value\n",
      "```\n\n第二段普通文字。\n\n第三段普通文字。",
    ]
    let text = ""
    for (const chunk of chunks) {
      text += chunk
      const result = incrementalParse(cache, text, { healTail: (t) => ({ text: t, pendingFromOffset: null }) })
      cache = result.cache
    }
    expect(cache.hasDefinition).toBe(false)
  })

  it("代码块内部先出现一次假的定义语法、代码块闭合之后又有真的定义语法——两种情况都要判断正确", () => {
    const cache = createParseCache()
    const mixed =
      "```markdown\n[ref]: /example\n```\n\n正文引用[链接][real]。\n\n[real]: /real-target\n\n最后一段。"
    const result = incrementalParse(cache, mixed)
    expect(result.cache.hasDefinition).toBe(true)
  })
})
