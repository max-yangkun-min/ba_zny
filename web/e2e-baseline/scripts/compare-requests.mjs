#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises"
import { compareReports } from "../lib/report.mjs"

const args = process.argv.slice(2)
const all = args.includes("--all")
const outIndex = args.indexOf("--out")
const out = outIndex >= 0 ? args[outIndex + 1] : null
const files = args.filter((a, i) => !a.startsWith("--") && (outIndex < 0 || i !== outIndex + 1))
if (files.length !== 2) {
  console.error("用法：node scripts/compare-requests.mjs <before.json> <after.json> [--all] [--out diff.md]")
  process.exit(1)
}
const [before, after] = await Promise.all(files.map(async (f) => JSON.parse(await readFile(f, "utf8"))))
const markdown = `${compareReports(before, after, { all })}\n`
if (out) {
  await writeFile(out, markdown)
  console.error(`已写入 ${out}`)
} else {
  process.stdout.write(markdown)
}
