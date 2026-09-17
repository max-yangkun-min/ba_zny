import { describe, expect, it } from "vitest"
import { healIncompleteMarkdown } from "../src/components/markdown/heal-incomplete"

/**
 * 直接对 `healIncompleteMarkdown` 的文本输出做断言——流式对照测试
 * （markdown-streaming-parity.test.tsx）只看 em/strong/del/code 这几种
 * 元素的结构判断，看不出"多补了一个不该补的字面星号"这类只影响原始
 * 文本、不影响最终结构判断的问题，需要单独覆盖。
 */
describe("healIncompleteMarkdown", () => {
  it("组合加粗斜体（***text***）已经完整闭合时不额外补星号——回归用例：正则把 *** 拆成 ** + *，闭合时顺序对不上栈顶会被误判成还没闭合", () => {
    const result = healIncompleteMarkdown("这是***重要结论***，请留意。")
    expect(result.text).toBe("这是***重要结论***，请留意。")
    expect(result.pendingFromOffset).toBeNull()
  })

  it("下划线写法的组合加粗斜体（___text___）同样不额外补下划线", () => {
    const result = healIncompleteMarkdown("这是___重要结论___，请留意。")
    expect(result.text).toBe("这是___重要结论___，请留意。")
    expect(result.pendingFromOffset).toBeNull()
  })

  it("两侧被空格包围的字面星号不会被当成强调符补闭合——回归用例：'2 * 3' 里的 * 不满足 flanking，CommonMark 视为字面量，不该在末尾补出多余的 *", () => {
    const result = healIncompleteMarkdown("计算方式是 2 * 3，请核对。")
    expect(result.text).toBe("计算方式是 2 * 3，请核对。")
    expect(result.pendingFromOffset).toBeNull()
  })

  it("真正未闭合的加粗仍然正常补闭合符（不能因为加了 flanking 判断就连正常场景也不补了）", () => {
    const result = healIncompleteMarkdown("这是**加粗内容还没写完")
    expect(result.text).toBe("这是**加粗内容还没写完**")
    expect(result.pendingFromOffset).not.toBeNull()
  })

  it("未闭合的单星号斜体正常补闭合符", () => {
    const result = healIncompleteMarkdown("这是*斜体内容还没写完")
    expect(result.text).toBe("这是*斜体内容还没写完*")
    expect(result.pendingFromOffset).not.toBeNull()
  })

  it("紧贴字母数字两侧的下划线（词内下划线）不参与强调符匹配，原样保留", () => {
    const result = healIncompleteMarkdown("变量名是 user_id_value 这种写法。")
    expect(result.text).toBe("变量名是 user_id_value 这种写法。")
    expect(result.pendingFromOffset).toBeNull()
  })

  it("组合加粗斜体未写完时正确补出剩余部分——三星号只写了开头两个字符对应的内容，结尾没写完", () => {
    const result = healIncompleteMarkdown("这是***重要结论还没写完")
    // 补全后重新解析应当能得到跟真正闭合等价的字符总量（3 个星号），
    // 不强制要求具体补成什么样的组合，只要求解析结果正确闭合。
    expect(result.text.endsWith("***")).toBe(true)
    expect(result.pendingFromOffset).not.toBeNull()
  })
})
