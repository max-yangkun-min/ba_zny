import { describe, expect, it } from "vitest"
import {
  countStableBlocks,
  createParseCache,
  incrementalParse,
  suppressPendingTableTail,
} from "../src/components/markdown/incremental"
import { parseMarkdown } from "../src/components/markdown/parse"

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
  const blockCount = 3 + Math.floor(rand() * 6)
  const blocks: string[] = []
  for (let i = 0; i < blockCount; i += 1) {
    blocks.push(FRAGMENT_POOL[Math.floor(rand() * FRAGMENT_POOL.length)])
  }
  return blocks.join("\n\n")
}

function buildRandomSlicePoints(rand: () => number, length: number): number[] {
  const points = new Set<number>()
  const sliceCount = 8 + Math.floor(rand() * 10)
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
