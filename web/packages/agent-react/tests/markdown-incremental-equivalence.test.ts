import { describe, expect, it } from "vitest"
import {
  countStableBlocks,
  createParseCache,
  incrementalParse,
  suppressPendingTableTail,
} from "../src/components/markdown/incremental"
import { parseMarkdown } from "../src/components/markdown/parse"

/**
 * 增量等价性质测试（对齐需求 6.2）：一批种子文档按不同字节数切片模拟流式
 * 追加，每个前缀位置增量渲染路径产出的结构都要等于对该前缀整篇重新解析
 * 的结构——增量解析只是性能优化，不能改变结果。
 *
 * 比较用 JSON.stringify 而不是直接引用比较：位置信息（line/column）在
 * 增量路径里没有被完整维护（`shiftPositions` 只平移 offset），只比较对
 * 渲染真正有意义的字段（type/value/depth/lang 等），排除 position。
 *
 * "整篇重新解析"这一侧也要套一遍 `suppressPendingTableTail`：疑似正在
 * 长成表格、还没能确定的尾部段落被刻意降级成不显示，是有意为之的显示层
 * 优化（避免闪烁），两边都做同样的降级才是公平对比——不这样处理的话，
 * 这个测试会把"刻意的显示层差异"和"增量解析真正算错了"混在一起报错。
 */
function stripPosition(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripPosition)
  if (node && typeof node === "object") {
    const { position: _position, ...rest } = node as Record<string, unknown>
    return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, stripPosition(value)]))
  }
  return node
}

function sliceEveryN(text: string, step: number): string[] {
  const prefixes: string[] = []
  for (let end = step; end < text.length; end += step) {
    prefixes.push(text.slice(0, end))
  }
  prefixes.push(text)
  return prefixes
}

const SEED_DOCUMENTS = [
  // 覆盖真实 AI 回复常见结构：标题 + 段落 + 列表 + 代码块 + 表格 + 加粗/链接。
  [
    "# 图书馆管理系统需求分析",
    "",
    "## 一、背景",
    "",
    "本系统旨在提升图书馆的**借还效率**，支持以下角色：",
    "",
    "- 读者",
    "- 管理员",
    "- 系统管理员",
    "",
    "## 二、核心流程",
    "",
    "1. 读者注册账号",
    "2. 检索并借阅图书",
    "3. 归还图书并结算逾期费用",
    "",
    "```python",
    "def borrow_book(user_id, book_id):",
    "    return True",
    "```",
    "",
    "详情参见 [借阅规则](https://example.com/rules) 一节。",
    "",
    "| 角色 | 权限 |",
    "| --- | --- |",
    "| 读者 | 借阅、归还 |",
    "| 管理员 | 审核、统计 |",
    "",
    "> 逾期超过 30 天将冻结账号。",
  ].join("\n"),
  // 覆盖任务列表、删除线、脚注、嵌套列表。
  [
    "## 待办事项",
    "",
    "- [x] 完成需求调研",
    "- [ ] 编写测试用例",
    "  - [ ] 单元测试",
    "  - [ ] 集成测试",
    "",
    "~~旧方案已废弃~~，改用新方案[^1]。",
    "",
    "[^1]: 新方案见附录 A。",
  ].join("\n"),
  // 覆盖长段落 + 多个未闭合标记穿插（模拟真实模型逐字输出）。
  "这是一段很长的说明文字，包含**多处加粗**、*多处斜体*、`多处代码`，以及一个指向 [官网](https://example.com) 的链接，用来验证增量解析在内容持续增长时始终跟整篇重新解析保持一致。",
]

function assertPrefixEquivalence(prefixes: string[]): void {
  let cache = createParseCache()
  for (const prefix of prefixes) {
    const result = incrementalParse(cache, prefix)
    cache = result.cache
    const fullReparseBlocks = parseMarkdown(prefix).children
    const expected = stripPosition(
      suppressPendingTableTail(fullReparseBlocks, countStableBlocks(fullReparseBlocks.length)),
    )
    const actual = stripPosition(result.root.children)
    expect(actual).toEqual(expected)
  }
}

describe("增量解析等价性质", () => {
  for (const [seedIndex, seed] of SEED_DOCUMENTS.entries()) {
    for (const step of [1, 3, 7, 16]) {
      it(`种子文档 ${seedIndex} 按 ${step} 字节切片追加，每个前缀都跟整篇重新解析一致`, () => {
        assertPrefixEquivalence(sliceEveryN(seed, step))
      })
    }
  }
})

/**
 * 随机化模糊测试（对齐调研 streamdown/DeepSeek Harness 测试套件的做法：
 * 大量随机拼装的文档 + 不固定步长切片，比固定的几篇种子文档更容易挖出
 * 状态机边界 bug——这次会话里踩过的"**闭合符被误判成开始标记"就是这类
 * 问题，靠手写种子文档不一定能覆盖到）。
 *
 * 用固定种子的小型 PRNG（mulberry32）保证失败时可复现，不依赖 Math.random。
 */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const FRAGMENT_POOL = [
  "# 一级标题",
  "## 二级标题内容",
  "这是一段普通文字。",
  "这段话里有**加粗内容**和*斜体内容*。",
  "还有`行内代码`和~~删除线~~混在一起。",
  "- 列表项一\n- 列表项二\n- 列表项三",
  "1. 有序项一\n2. 有序项二",
  "- [x] 已完成任务\n- [ ] 未完成任务",
  "```python\ndef f(x):\n    return x + 1\n```",
  "> 这是一段引用文字。",
  "[一个链接](https://example.com/path)",
  "| 列一 | 列二 |\n| --- | --- |\n| a | b |",
  "---",
  "混合**加粗**与`代码`以及[链接](https://example.com)的一行。",
]

function buildRandomDocument(rand: () => number): string {
  const blockCount = 3 + Math.floor(rand() * 6) // 3~8 个块
  const blocks: string[] = []
  for (let i = 0; i < blockCount; i += 1) {
    blocks.push(FRAGMENT_POOL[Math.floor(rand() * FRAGMENT_POOL.length)])
  }
  return blocks.join("\n\n")
}

function buildRandomSlicePoints(rand: () => number, length: number): number[] {
  const points = new Set<number>()
  const sliceCount = 8 + Math.floor(rand() * 10) // 8~17 个不固定的切片点
  for (let i = 0; i < sliceCount; i += 1) {
    points.add(1 + Math.floor(rand() * length))
  }
  points.add(length)
  return [...points].sort((a, b) => a - b)
}

describe("定义语法检测不重复扫描已确认的前缀", () => {
  it("回归用例：没有定义语法时，每次追加都应该只把扫描进度往前推，不会停在 0 反复重扫全文", () => {
    let cache = createParseCache()
    const lines = ["普通段落一", "普通段落二", "普通段落三", "普通段落四"]
    let text = ""
    let previousOffset = -1
    for (const line of lines) {
      text += (text ? "\n\n" : "") + line
      const result = incrementalParse(cache, text)
      cache = result.cache
      expect(cache.hasDefinition).toBe(false)
      // 每次都新增了一个已经用 \n\n 收尾的完整行，扫描进度必须严格前进，
      // 不能停在原地——停在原地就说明又在从头扫一遍全部累积文本。
      expect(cache.definitionScanOffset).toBeGreaterThan(previousOffset)
      previousOffset = cache.definitionScanOffset
    }
  })

  it("定义语法出现在很晚才追加的一行也能正确探测到，并且一旦探测到就不会再变回增量路径", () => {
    let cache = createParseCache()
    const before = "普通段落一\n\n普通段落二\n\n普通段落三"
    let result = incrementalParse(cache, before)
    cache = result.cache
    expect(cache.hasDefinition).toBe(false)

    const withDefinition = `${before}\n\n[ref]: https://example.com`
    result = incrementalParse(cache, withDefinition)
    cache = result.cache
    expect(cache.hasDefinition).toBe(true)

    // 之后哪怕只是继续纯追加、不再涉及任何定义语法，也应该保持 true——
    // 这是既有设计里"一票否决，不会再变回增量路径"的既定语义，不是这次
    // 改动引入的新行为，这里只是确认优化扫描方式没有破坏这条既有语义。
    result = incrementalParse(cache, `${withDefinition}\n\n又一段普通文字`)
    expect(result.cache.hasDefinition).toBe(true)
  })
})

describe("增量解析等价性质（随机模糊测试，固定种子可复现）", () => {
  const rand = mulberry32(20260916)
  const documentCount = 30
  for (let docIndex = 0; docIndex < documentCount; docIndex += 1) {
    const document = buildRandomDocument(rand)
    const slicePoints = buildRandomSlicePoints(rand, document.length)
    it(`随机文档 ${docIndex}（不固定步长切片，种子 20260916）`, () => {
      const prefixes = slicePoints.map((end) => document.slice(0, end))
      assertPrefixEquivalence(prefixes)
    })
  }
})
