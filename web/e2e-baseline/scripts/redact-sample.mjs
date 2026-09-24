#!/usr/bin/env node
// 对已有的录制样本重新套一遍脱敏规则（lib/sample-redact.mjs），原地改写，不需要重录。
// 脱敏规则更新后用它处理已提交的样本，省掉一次真实模型调用。
// 用法：node scripts/redact-sample.mjs <sample.json>... [--host <录制时的后端主机名>]...
//   --host  录制时前端 / 登录地址的主机名（如 box），任意端口的 http(s)://<host> 换成 backend.example
// 会话 id、用户 id 在录制时已经替换过，这里只套不依赖录制身份的规则。
import { readFile, writeFile } from "node:fs/promises"
import { createSampleRedactor } from "../lib/sample-redact.mjs"

const args = process.argv.slice(2)
const hosts = []
const files = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--host") hosts.push(args[++i])
  else files.push(args[i])
}
if (!files.length) {
  console.error("用法：node scripts/redact-sample.mjs <sample.json>... [--host <主机名>]...")
  process.exit(1)
}
const redact = createSampleRedactor({ hosts })
for (const file of files) {
  const sample = JSON.parse(await readFile(file, "utf8"))
  const next = {
    ...sample,
    frames: redact(sample.frames),
    history: { ...sample.history, snapshots: redact(sample.history.snapshots) },
  }
  if (sample.history.entries) next.history.entries = redact(sample.history.entries)
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`)
  console.error(`已重新脱敏 ${file}`)
}
