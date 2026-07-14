// src/bg/util.js 的行为锁定测试（background.js 模块化重构安全网）。
// 运行：node browser-extension/tests/bg-util.test.mjs
import assert from "node:assert/strict";
import {
  sleep,
  parseFrameRef,
  isControllableUrl,
  isWaitingForFinalUrl,
} from "../src/bg/util.js";

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

// sleep
check("sleep 返回 Promise 且会 resolve", async () => {
  const p = sleep(1);
  assert.ok(p instanceof Promise);
});
await sleep(1); // 确认可 await 不抛

// parseFrameRef
check("parseFrameRef 带 frame 前缀 → 拆出 frameIds", () => {
  assert.deepEqual(parseFrameRef("frame_3:ref_12"), {
    refId: "ref_12",
    target: { frameIds: [3] },
  });
});
check("parseFrameRef 裸 ref → target 为空", () => {
  assert.deepEqual(parseFrameRef("ref_7"), { refId: "ref_7", target: {} });
});
check("parseFrameRef 空输入 → 原样返回 + 空 target", () => {
  assert.deepEqual(parseFrameRef(""), { refId: "", target: {} });
  assert.deepEqual(parseFrameRef(undefined), { refId: undefined, target: {} });
});
check("parseFrameRef 非法格式不误匹配", () => {
  assert.deepEqual(parseFrameRef("frame_x:ref_1"), {
    refId: "frame_x:ref_1",
    target: {},
  });
});

// isControllableUrl
check("isControllableUrl 普通 http/https 可控", () => {
  assert.equal(isControllableUrl("https://example.com"), true);
  assert.equal(isControllableUrl("http://localhost:5179/app"), true);
});
check("isControllableUrl 受限页均不可控", () => {
  for (const u of [
    "chrome://settings",
    "edge://flags",
    "about:blank",
    "chrome-extension://abc/x.html",
    "file:///c:/x.txt",
    "devtools://devtools/bundled/x.html",
  ]) {
    assert.equal(isControllableUrl(u), false, u);
  }
});
check("isControllableUrl 大小写不敏感", () => {
  assert.equal(isControllableUrl("CHROME://settings"), false);
});
check("isControllableUrl 空值 → false", () => {
  assert.equal(isControllableUrl(""), false);
  assert.equal(isControllableUrl(null), false);
  assert.equal(isControllableUrl(undefined), false);
});

// isWaitingForFinalUrl
check("isWaitingForFinalUrl 空/about:blank → true", () => {
  assert.equal(isWaitingForFinalUrl(""), true);
  assert.equal(isWaitingForFinalUrl(null), true);
  assert.equal(isWaitingForFinalUrl("about:blank"), true);
  assert.equal(isWaitingForFinalUrl("ABOUT:BLANK"), true);
});
check("isWaitingForFinalUrl 真实 URL → false", () => {
  assert.equal(isWaitingForFinalUrl("https://example.com"), false);
});

console.log(`\nbg-util: ${passed} 项全部通过`);
