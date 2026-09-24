#!/usr/bin/env node
// 由请求基线 JSON 重新生成易读的 Markdown 汇总（用例跑完会自动生成，这里用于手工重建）。
// 用法：node scripts/summarize-requests.mjs <requests.json> [--out requests.md]
import { readFile, writeFile } from "node:fs/promises"
import { reportMarkdown } from "../lib/report.mjs"

const args = process.argv.slice(2)
const outIndex = args.indexOf("--out")
const out = outIndex >= 0 ? args[outIndex + 1] : null
const file = args.find((a, i) => !a.startsWith("--") && (outIndex < 0 || i !== outIndex + 1))
if (!file) {
  console.error("用法：node scripts/summarize-requests.mjs <requests.json> [--out requests.md]")
  process.exit(1)
}
const markdown = `${reportMarkdown(JSON.parse(await readFile(file, "utf8")))}\n`
if (out) await writeFile(out, markdown)
else process.stdout.write(markdown)
