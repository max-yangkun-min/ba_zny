import { cjk } from "@streamdown/cjk"
import { render } from "@testing-library/react"
import { Streamdown } from "streamdown"
import { describe, expect, it } from "vitest"
import { MarkdownRenderer } from "../src/components/markdown"

/**
 * 流式增量渲染对照真实 streamdown。`streamdown` 只作为这里的验证基准
 * （devDependency，不进生产依赖）——带上 `@streamdown/cjk` 插件，因为
 * 迁移前的真实生产配置就带着它（`apps/web` 至今保留这个依赖，`parse.ts`
 * 也带上了同等效果的 `cjkFriendlyExtension`），不带这个插件的裸
 * `<Streamdown>` 不能代表迁移前的真实行为，会把我们自己的正确修复
 * 误判成"跟基准不一致"。
 *
 * 不逐字节比较完整 HTML/文字——streamdown 自带的默认代码块/表格控件文案
 * （"Copy"/下载按钮之类）跟我们自己套的外壳本来就不一样，逐字节比较只会
 * 制造大量已知差异的噪音。这里只比较"行内格式化语义"这个真正决定正确性
 * 的窄口径：加粗/斜体/删除线/行内代码/链接分别有几个、每个的文字内容
 * 是什么——这正是加粗 bug 这类"标记没生效"问题会露出来的地方，而不会被
 * 代码块控件这类无关差异掩盖。
 *
 * 逐字符比较"什么时候第一次出现格式化"这件事，在采用"未闭合标记立即按
 * 最终形态渲染、只打 pending 标记"的架构之后不再是正确的验证口径——我们
 * 现在故意比 streamdown 更早展示格式化（这正是这次重做要达到的效果，
 * 用户已经确认"开始做吧"），跟 streamdown 逐字符比时机只会制造大量预期
 * 之内的噪音。真正要验证的是两件事：
 * 1. 文档写完时，双方对"到底是不是加粗/斜体/删除线"这个结构性判断一致
 *    （删除线已停用，作为明确差异；`assertFinalStateParity`）——这才是加粗 bug 那类真实缺陷会露出来
 *    的地方。
 * 2. 我们自己的"已确认（非 pending）格式化，后续帧里必须原样还在"这条
 *    不变量本身成立（`assertConfirmedFormattingIsMonotonic`），不依赖
 *    streamdown 作参照。
 */
/** streamdown 把加粗渲染成 `<span data-streamdown="strong">`（不是语义化的
 * `<strong>`），把链接渲染成 `<button data-streamdown="link">`（不暴露
 * href，URL 只存在闭包里点击时才用到）——探测过它实际产出的 DOM 才发现，
 * 不是文档能查到的公开约定。用 `data-streamdown` 属性选择器同时兼容
 * streamdown 和我们自己的语义化标签，链接只比文字内容，不比 href（对
 * streamdown 那一侧没有意义）。 */
function extractInlineFormatting(container: HTMLElement, options: { confirmedOnly?: boolean } = {}) {
  const isConfirmed = (el: Element) =>
    !options.confirmedOnly || el.getAttribute("data-markdown-pending") !== "true"
  return {
    strong: [...container.querySelectorAll('strong, [data-streamdown="strong"]')]
      .filter(isConfirmed)
      .map((el) => el.textContent),
    em: [...container.querySelectorAll('em, [data-streamdown="emphasis"]')]
      .filter(isConfirmed)
      .map((el) => el.textContent),
    del: [...container.querySelectorAll('del, [data-streamdown="strikethrough"]')]
      .filter(isConfirmed)
      .map((el) => el.textContent),
    // 行内代码可能出现在代码块的 <pre><code> 里，只看不在 <pre> 里的
    // <code>，避免代码块本身的控件差异干扰。
    inlineCode: [...container.querySelectorAll('code, [data-streamdown="inline-code"]')]
      .filter((el) => !el.closest("pre"))
      .filter(isConfirmed)
      .map((el) => el.textContent),
    links: [...container.querySelectorAll('a, [data-streamdown="link"]')].map((el) => el.textContent),
  }
}

/** 文档写完（不存在未闭合标记，healTail 不需要补任何东西）时，两边对
 * "结构上到底是不是加粗/斜体/删除线/行内代码/链接"这个判断必须一致。
 * 这是真正决定正确性的地方——时机差异是预期之内的，结构判断分歧才是 bug。 */
function assertFinalStateParity(name: string, document: string) {
  // 用 static（非流式）模式渲染完整文档——streaming 模式下 streamdown
  // 自己的"未闭合标记"启发式一次性喂入完整字符串会有节点错乱的已知问题
  // （比如把后面所有加粗都判断成未闭合），跟增量健壮性无关，不是这里要
  // 验证的对象；static 模式两边都是对"完整文档"做一次性标准解析，才是
  // 公平的结构判断对照。
  const streamdownRender = render(
    <Streamdown mode="static" plugins={{ cjk }}>
      {document}
    </Streamdown>,
  )
  const newRender = render(<MarkdownRenderer mode="static">{document}</MarkdownRenderer>)
  try {
    const expected = extractInlineFormatting(streamdownRender.container)
    // 删除线语法已移除，不再沿用 streamdown 的删除线结构。
    expected.del = []
    const actual = extractInlineFormatting(newRender.container)
    if (document.includes("~~")) expect(newRender.container.textContent).toContain("~~")
    expect(actual, `[${name}] 文档完整写完后，行内格式化结构判断跟 streamdown 不一致`).toEqual(expected)
  } finally {
    streamdownRender.unmount()
    newRender.unmount()
  }
}

/** 逐字符推进，只看自己的渲染结果：任何一步里"已确认（非 pending）"的
 * 加粗/斜体/删除线/行内代码，到了下一步必须原样还在（同样的文字、同样
 * 数量，不会消失也不会变成别的）——这是"已输出就代表固定了，不应该出现
 * 格式上的变化"这条硬约束的可验证版本。链接只在真正解析出 `(url)` 后才
 * 会出现，出现时已经是确定形态，同样纳入这条不变量。 */
/** 按 JSON 序列化后的值分组计数——多重集比较用，避免"少了一个又多了一个
 * 内容相同的元素"被 `.some()` 式的存在性检查误判为没有变化。 */
function countByValue(items: unknown[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    const serialized = JSON.stringify(item)
    counts.set(serialized, (counts.get(serialized) ?? 0) + 1)
  }
  return counts
}

function assertConfirmedFormattingIsMonotonic(name: string, document: string) {
  const { container, rerender, unmount } = render(<MarkdownRenderer mode="streaming">{""}</MarkdownRenderer>)
  try {
    let previous = extractInlineFormatting(container, { confirmedOnly: true })
    for (let end = 1; end <= document.length; end += 1) {
      const prefix = document.slice(0, end)
      rerender(<MarkdownRenderer mode="streaming">{prefix}</MarkdownRenderer>)
      const current = extractInlineFormatting(container, { confirmedOnly: true })
      for (const key of Object.keys(previous) as Array<keyof typeof previous>) {
        const prevCounts = countByValue(previous[key] as unknown[])
        const currCounts = countByValue(current[key] as unknown[])
        for (const [serialized, prevCount] of prevCounts) {
          expect(
            currCounts.get(serialized) ?? 0,
            `[${name}] 在第 ${end} 个字符处（前缀="${prefix}"），已确认的 ${key} 元素 ${serialized} 数量减少了（消失或被替换）`,
          ).toBeGreaterThanOrEqual(prevCount)
        }
      }
      previous = current
    }
  } finally {
    unmount()
  }
}

/** 覆盖尽量多的真实场景组合：多处加粗/斜体交替、加粗紧跟着另一个加粗、
 * 加粗内部还有行内代码、链接夹在加粗里、删除线、CJK 标点紧贴标记两侧
 * （中文场景没有空格分隔，边界判定更容易出错）。 */
const PARITY_CORPUS: Record<string, string> = {
  单个加粗: "这是**一处加粗内容**，后面还有更多文字。",
  多个加粗依次出现: "第一个**加粗一**，然后第二个**加粗二**，最后正常结尾。",
  加粗紧邻无空格: "**加粗一**紧接着**加粗二**没有间隔。",
  加粗与斜体交替: "先是**加粗**，然后是*斜体*，再来一次**加粗**和*斜体*。",
  加粗内部有行内代码: "这里**加粗里面还有`代码`片段**结束。",
  加粗包着链接: "点击**[这个链接](https://example.com)**查看详情。",
  删除线与加粗混合: "~~已经过时~~，现在改成**新方案**了。",
  中文标点紧贴标记: "重点是**核心结论**：不能这样做。（**补充**）",
  中文标点紧贴闭合标记且后面紧跟汉字: "这一回问的是：**武力凭什么兑现？**答案是：武力本身不是凭。",
  下划线写法的加粗: "这是__下划线加粗__的写法。",
  单星号斜体紧邻文字: "这是*斜体内容*紧接着的文字。",
  长段落多次交替格式化:
    "报告显示**销售额增长**明显，其中*华东区*表现最好，`SKU-1024` 系列贡献最大，" +
    "但**华南区**出现~~下滑~~企稳，详见[原始数据](https://example.com/data)。",
  组合加粗斜体三星号: "这是***重要结论***，请留意。",
  组合加粗斜体下划线三重: "这是___重要结论___，请留意。",
  空格夹着的字面星号不是强调符: "计算方式是 2 * 3 * 4，结果是 24。",
  加粗跨越冻结边界:
    "第一段**已经闭合的加粗**结束。\n\n第二段普通文字。\n\n第三段普通文字。\n\n第四段普通文字。",
}

describe("流式增量渲染 —— 结构判断对照 streamdown、确认态单调不变", () => {
  for (const [name, document] of Object.entries(PARITY_CORPUS)) {
    it(`${name}：文档写完后结构判断跟 streamdown 一致`, () => {
      assertFinalStateParity(name, document)
    })
    it(`${name}：已确认格式化在后续帧里保持不变`, () => {
      assertConfirmedFormattingIsMonotonic(name, document)
    })
  }
})
