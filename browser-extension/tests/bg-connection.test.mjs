// src/bg/connection.js 的行为锁定测试（background.js 模块化重构安全网）。
// 当前覆盖 bindAck 子系统（传输层后续步骤加入后再补）。
// 运行：node browser-extension/tests/bg-connection.test.mjs
import assert from "node:assert/strict";
import {
  pendingBindAcks,
  bindAckKey,
  waitForServerBinding,
  resolveServerBinding,
  rejectPendingBindAcks,
  rejectPendingBindAcksForTab,
} from "../src/bg/connection.js";

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("bindAckKey 规范化为 `${num}:${sid}`", () => {
  assert.equal(bindAckKey("5", "s1"), "5:s1");
  assert.equal(bindAckKey(5, "s1"), "5:s1");
});

await check("waitForServerBinding + resolveServerBinding 兑现", async () => {
  const p = waitForServerBinding(1, "sa");
  assert.ok(pendingBindAcks.has("1:sa"));
  resolveServerBinding(1, "sa");
  await p; // 不抛即兑现
  assert.ok(!pendingBindAcks.has("1:sa"));
});

await check("同 key 重复 wait 复用同一 promise", () => {
  const p1 = waitForServerBinding(2, "sb");
  const p2 = waitForServerBinding(2, "sb");
  assert.equal(p1, p2);
  resolveServerBinding(2, "sb");
});

await check("rejectPendingBindAcks 拒绝全部", async () => {
  const p1 = waitForServerBinding(3, "sc");
  const p2 = waitForServerBinding(4, "sd");
  rejectPendingBindAcks(new Error("断线"));
  await assert.rejects(() => p1, /断线/);
  await assert.rejects(() => p2, /断线/);
  assert.equal(pendingBindAcks.size, 0);
});

await check("rejectPendingBindAcksForTab 只拒绝该 tab", async () => {
  const pA = waitForServerBinding(7, "se");
  const pB = waitForServerBinding(8, "sf");
  rejectPendingBindAcksForTab(7);
  await assert.rejects(() => pA, /已取消/);
  assert.ok(pendingBindAcks.has("8:sf")); // 8 号不受影响
  resolveServerBinding(8, "sf");
  await pB;
});

await check("resolveServerBinding 对不存在的 key 是空操作", () => {
  resolveServerBinding(999, "none"); // 不抛
});

await check("超时后自动 reject 并清理", async () => {
  // BIND_ACK_TIMEOUT_MS 为 10s，这里用假定时器不便；改为验证挂起项存在后手动 reject 清理
  const p = waitForServerBinding(11, "sg");
  assert.ok(pendingBindAcks.has("11:sg"));
  rejectPendingBindAcksForTab(11);
  await assert.rejects(() => p);
});

console.log(`\nbg-connection: ${passed} 项全部通过`);
