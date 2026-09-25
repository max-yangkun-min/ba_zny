import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { render } from "@testing-library/react"
import { describe, it } from "vitest"
import { MarkdownContent } from "../src/chat/markdown/MarkdownContent"
import { MARKDOWN_DOM_CORPUS } from "./fixtures/markdown-dom/corpus"

/**
 * Markdown DOM 基线录制脚本（对齐需求 6.1，`tasks.md` 阶段一任务 1）。
 *
 * 当前提交的 `*.snapshot.html` 是**迁移前**用还是 `<Streamdown>` 实现的
 * 旧版 `MarkdownContent` 录制的，见 `markdown-dom-baseline.compare.test.tsx`
 * 对照新渲染器逐条验证过（文字内容一致 + 结构性硬契约单独断言，已知的
 * 简化项——表格/图片工具栏、脚注标题——记录在那个文件里）；这份历史基线
 * 就是"迁移前后行为一致"的证据，不应该被覆盖。
 *
 * `MarkdownContent` 现在已经切到新渲染器，这个脚本此后的作用变成：*以后*
 * 真的要故意改变渲染行为时，重跑它生成新的 `*.snapshot.html`，看 git diff
 * 确认改动都是预期的再提交——不是拿它去恢复"streamdown 版"基线（那份
 * 已经在 git 历史里，不会再变了）。这个测试文件本身**不断言**，只是
 * "录制脚本"，默认跳过，手动打开环境变量才跑：
 *
 *   RECORD_MARKDOWN_DOM_BASELINE=1 pnpm vitest run tests/markdown-dom-baseline.record.test.tsx
 */
function normalizeHtml(html: string): string {
  return html.replace(/>\s+</g, "><").trim()
}

const FIXTURE_DIR = join(__dirname, "fixtures/markdown-dom")

describe.skipIf(process.env.RECORD_MARKDOWN_DOM_BASELINE !== "1")("录制 Markdown DOM 基线", () => {
  for (const [name, markdown] of Object.entries(MARKDOWN_DOM_CORPUS)) {
    it(`记录 ${name}`, () => {
      const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>)
      const html = normalizeHtml(container.innerHTML)
      const path = join(FIXTURE_DIR, `${name}.snapshot.html`)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `${html}\n`)
    })
  }
})

// 保证目录存在，即使上面因为环境变量没打开也不影响其它测试引用这个目录。
if (!existsSync(FIXTURE_DIR)) mkdirSync(FIXTURE_DIR, { recursive: true })
