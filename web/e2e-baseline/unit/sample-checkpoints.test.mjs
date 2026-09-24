// 录制样本缺少回放 / 断线检查点时不能写出。运行：pnpm test:unit
import assert from "node:assert/strict"
import { test } from "node:test"
import { missingCategories, missingCheckpoints } from "../lib/sample-checkpoints.mjs"

test("两个检查点都在：通过", () => {
  assert.equal(missingCheckpoints({ replay_join_at: 21, reconnect_gap: [8, 11] }), null)
})

test("运行中快照全部丢弃、没有回放检查点：拒绝", () => {
  const problem = missingCheckpoints({ reconnect_gap: [8, 11] })
  assert.match(problem, /replay_join_at/)
  assert.doesNotMatch(problem, /reconnect_gap/)
})

test("录制太短、没有断线检查点：拒绝", () => {
  const problem = missingCheckpoints({ replay_join_at: 21 })
  assert.match(problem, /reconnect_gap/)
  assert.doesNotMatch(problem, /replay_join_at/)
})

test("两个都缺：同时列出", () => {
  const problem = missingCheckpoints({})
  assert.match(problem, /replay_join_at/)
  assert.match(problem, /reconnect_gap/)
})

test("检查点为 0 也算存在（只看是否缺失，不看真假值）", () => {
  assert.equal(missingCheckpoints({ replay_join_at: 0, reconnect_gap: [0, 3] }), null)
})

test("S4 类别齐全（可以多出其他类别）：通过", () => {
  assert.equal(missingCategories(["ask_unanswered", "plan_update", "text", "thinking", "tool_error", "tool_success"]), null)
})

test("模型跳过了提问：拒绝并指出缺 ask_unanswered", () => {
  const problem = missingCategories(["plan_update", "text", "tool_success"])
  assert.match(problem, /ask_unanswered/)
  assert.doesNotMatch(problem, /plan_update|tool_success/)
})

test("只有纯文本回复：三个必需类别都列出", () => {
  const problem = missingCategories(["text"])
  for (const category of ["plan_update", "tool_success", "ask_unanswered"]) assert.match(problem, new RegExp(category))
})
