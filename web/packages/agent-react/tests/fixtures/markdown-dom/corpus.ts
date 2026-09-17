/**
 * 迁移前后都要跑的同一份 Markdown 用例语料——覆盖表格、任务列表、脚注、
 * 嵌套列表、代码块（含语言标注）、未闭合语法（未闭合加粗/链接/围栏代码
 * 块），对齐需求 6.1。SDK 版 `MarkdownContent` 目前不使用自定义标签/
 * mermaid，这些 apps/web 独有能力的语料留给 PR②（apps/web 切换）落地时
 * 再补，跟那边的 `MarkdownContent` 一起录制——现在录了也没有消费方能跑。
 *
 * 改渲染行为之前想确认是不是"预期变化"：重跑
 * `pnpm vitest run tests/markdown-dom-baseline.record.test.tsx` 会覆盖
 * 写回 `*.snapshot.html`，先看 git diff 再决定要不要提交。
 */
export const MARKDOWN_DOM_CORPUS: Record<string, string> = {
  headings_and_paragraph: "# 一级标题\n\n## 二级标题\n\n一段普通文字，包含**加粗**、*斜体*、`行内代码`。",
  unordered_list: "- 第一项\n- 第二项\n  - 嵌套项\n- 第三项",
  ordered_list_custom_start: "3. 第三项\n4. 第四项\n5. 第五项",
  task_list: "- [x] 已完成任务\n- [ ] 未完成任务\n- [ ] 另一个未完成任务",
  table_with_alignment: "| 左对齐 | 居中 | 右对齐 |\n| :--- | :---: | ---: |\n| a | b | c |\n| 11 | 22 | 33 |",
  fenced_code_with_lang: "```typescript\nconst a: number = 1\nfunction f() { return a }\n```",
  fenced_code_no_lang: "```\nplain text block\n```",
  blockquote: "> 这是一段引用\n> 跨越两行",
  link_and_image: "[官网](https://example.com \"标题\") 和 ![alt文字](https://example.com/a.png)",
  strikethrough: "~~已废弃的内容~~ 和正常内容",
  footnote: "正文引用一个脚注[^note]。\n\n[^note]: 这是脚注内容。",
  thematic_break: "上半部分\n\n---\n\n下半部分",
  nested_blockquote_with_list: "> 引用块内的列表：\n>\n> - 项目一\n> - 项目二",
  incomplete_bold: "这是一段**没有闭合的加粗文字",
  incomplete_link: "这是一个 [没有闭合的链接",
  incomplete_fenced_code: "```python\ndef f():\n    pass",
  mixed_incomplete_and_complete: "已经完成的**加粗**，还有*没有闭合的斜体",
  hard_line_break: "第一行  \n第二行（上面两个空格触发硬换行）",
  autolink: "直接粘贴 https://example.com/path 一个链接",
}
