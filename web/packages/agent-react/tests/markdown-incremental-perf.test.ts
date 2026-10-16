import { describe, it } from "vitest"
import { createParseCache, incrementalParse } from "../src/components/markdown/incremental"
import { healIncompleteMarkdown } from "../src/components/markdown/heal-incomplete"
import { parseMarkdown } from "../src/components/markdown/parse"

/**
 * 性能回归证据（对齐 tasks.md 阶段三任务 13）：仿照 streamdown PR #608 的
 * benchmark 方式，模拟"长文档基础上持续追加"这个真实流式场景，对比
 * "每次都对累计到达的全部内容整篇重新解析"（旧路径的性能特征——不管是
 * streamdown 用 marked.Lexer 全量 lex，还是直接用 mdast-util-from-markdown
 * 全量重新解析，复杂度都是 O(当前长度)，整段流式过程是 O(N²)）跟"增量
 * 解析只重新解析尾部"（`incremental.ts`）的总耗时。
 *
 * 不是标准单测（不断言阈值——CI 机器性能抖动会让固定阈值变成不稳定测试），
 * 只打印数字供 PR 描述引用。默认跳过（不计入 CI 常规耗时/分片），需要时
 * 手动打开环境变量单独跑：
 *
 *   RUN_MARKDOWN_INCREMENTAL_PERF=1 pnpm vitest run tests/markdown-incremental-perf.test.ts
 */
function buildLongDocument(paragraphCount: number): string {
  const paragraphs: string[] = []
  for (let index = 0; index < paragraphCount; index += 1) {
    paragraphs.push(
      `## 第 ${index} 节标题\n\n这是第 ${index} 段正文内容，包含**加粗**、*斜体*、\`行内代码\`，还有一个列表：\n\n- 要点一\n- 要点二\n- 要点三\n\n\`\`\`python\ndef step_${index}():\n    return ${index}\n\`\`\`\n`,
    )
  }
  return paragraphs.join("\n")
}

function benchmarkFullReparse(fullText: string, chunkSize: number): number {
  let accumulated = ""
  const start = performance.now()
  for (let offset = 0; offset < fullText.length; offset += chunkSize) {
    accumulated = fullText.slice(0, offset + chunkSize)
    parseMarkdown(accumulated)
  }
  parseMarkdown(fullText)
  return performance.now() - start
}

function benchmarkIncremental(fullText: string, chunkSize: number): number {
  let cache = createParseCache()
  const start = performance.now()
  for (let offset = 0; offset < fullText.length; offset += chunkSize) {
    const prefix = fullText.slice(0, offset + chunkSize)
    const result = incrementalParse(cache, prefix)
    cache = result.cache
  }
  const result = incrementalParse(cache, fullText)
  cache = result.cache
  return performance.now() - start
}

describe.skipIf(process.env.RUN_MARKDOWN_INCREMENTAL_PERF !== "1")("增量解析性能基准（不断言，只打印）", () => {
  it("长文档持续追加：整篇重新解析 vs 增量解析", () => {
    const document = buildLongDocument(40)
    const chunkSize = 30

    const fullReparseMs = benchmarkFullReparse(document, chunkSize)
    const incrementalMs = benchmarkIncremental(document, chunkSize)

    console.log(
      [
        "",
        `文档长度：${document.length} 字符，模拟 ${Math.ceil(document.length / chunkSize)} 次追加`,
        `整篇重新解析总耗时：${fullReparseMs.toFixed(1)}ms`,
        `增量解析总耗时：${incrementalMs.toFixed(1)}ms`,
        `提速倍数：${(fullReparseMs / incrementalMs).toFixed(1)}x`,
        "",
      ].join("\n"),
    )
  })

  it("块密集且夹带大表格的长文档：单帧耗时不应该出现明显尖峰", () => {
    const sections: string[] = []
    for (let index = 0; index < 60; index += 1) {
      sections.push(`### 第 ${index} 条\n\n结论 ${index}：**要点**说明。`)
    }
    const tableRows = Array.from({ length: 30 }, (_, i) => `| 项目 ${i} | 说明文字比较长的第 ${i} 行内容 | 状态 ${i} |`)
    const table = ["| 项目 | 说明 | 状态 |", "| --- | --- | --- |", ...tableRows].join("\n")
    const document = [...sections.slice(0, 30), table, ...sections.slice(30)].join("\n\n")

    let cache = createParseCache()
    const frameTimes: number[] = []
    const step = 3
    for (let end = step; end <= document.length; end += step) {
      const frameStart = performance.now()
      const result = incrementalParse(cache, document.slice(0, end), { healTail: healIncompleteMarkdown })
      cache = result.cache
      frameTimes.push(performance.now() - frameStart)
    }
    const max = Math.max(...frameTimes)
    const over16ms = frameTimes.filter((t) => t > 16).length
    console.log(
      `块密集文档：${document.length} 字符，${frameTimes.length} 帧，最长单帧 ${max.toFixed(2)}ms，超过 16ms 掉帧线的帧数：${over16ms}`,
    )
  })
})
