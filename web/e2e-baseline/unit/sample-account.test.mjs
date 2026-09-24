// 录会话样本的账号守卫。运行：pnpm test:unit
import assert from "node:assert/strict"
import { test } from "node:test"
import { sampleAccountProblem } from "../lib/sample-account.mjs"

test("合成账号、普通权限：允许写样本", () => {
  assert.equal(sampleAccountProblem({ username: "baseline_bot", is_admin: false }, "baseline_bot"), null)
})

test("没有配置合成账号：拒绝", () => {
  assert.match(sampleAccountProblem({ username: "baseline_bot", is_admin: false }, undefined), /BASELINE_SAMPLE_ACCOUNT/)
})

test("登录的是别的账号：拒绝", () => {
  assert.match(sampleAccountProblem({ username: "superadmin", is_admin: true }, "baseline_bot"), /不是/)
})

test("账号名对上但是管理员：拒绝", () => {
  assert.match(sampleAccountProblem({ username: "baseline_bot", is_admin: true }, "baseline_bot"), /管理员/)
})

test("没有 is_admin 字段：按不满足处理", () => {
  assert.match(sampleAccountProblem({ username: "baseline_bot" }, "baseline_bot"), /is_admin=false/)
})

test("is_admin=false 但带管理员角色：拒绝", () => {
  assert.match(sampleAccountProblem({ username: "baseline_bot", is_admin: false, role: "superadmin" }, "baseline_bot"), /角色/)
  assert.match(sampleAccountProblem({ username: "baseline_bot", is_admin: false, roles: ["user", "Admin"] }, "baseline_bot"), /角色/)
})

test("拿不到账号信息：拒绝", () => {
  assert.match(sampleAccountProblem(null, "baseline_bot"), /拿不到/)
})
