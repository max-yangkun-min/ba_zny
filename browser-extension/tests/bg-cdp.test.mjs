// src/bg/cdp.js 的行为锁定测试（background.js 模块化重构安全网）。
// cdp.js 依赖 chrome.debugger，故先注入 mock 再动态 import。
// 运行：node browser-extension/tests/bg-cdp.test.mjs
import assert from "node:assert/strict";

// --- chrome.debugger mock ---
const calls = { attach: [], detach: [], send: [] };
let detachListener = null;
let sendImpl = async () => ({ ok: true });

globalThis.chrome = {
  debugger: {
    attach: async (target) => {
      calls.attach.push(target.tabId);
    },
    detach: async (target) => {
      calls.detach.push(target.tabId);
    },
    sendCommand: async (target, method, params) => {
      calls.send.push({ tabId: target.tabId, method, params });
      return sendImpl(target, method, params);
    },
    onDetach: {
      addListener: (fn) => {
        detachListener = fn;
      },
    },
  },
};

const { debuggerAttached, attachDebugger, detachDebugger, cdp } = await import(
  "../src/bg/cdp.js"
);

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("onDetach 监听在 import 时已注册", () => {
  assert.equal(typeof detachListener, "function");
});

await check("attachDebugger 首次附着并记录", async () => {
  await attachDebugger(1);
  assert.ok(debuggerAttached.has(1));
  assert.deepEqual(calls.attach, [1]);
});

await check("attachDebugger 已附着则去重（不重复 attach）", async () => {
  await attachDebugger(1);
  assert.deepEqual(calls.attach, [1]); // 仍只有一次
});

await check("detachDebugger 解除并清除记录", async () => {
  await detachDebugger(1);
  assert.ok(!debuggerAttached.has(1));
  assert.deepEqual(calls.detach, [1]);
});

await check("detachDebugger 未附着则空操作", async () => {
  calls.detach.length = 0;
  await detachDebugger(99);
  assert.deepEqual(calls.detach, []);
});

await check("cdp 正常路径：先 attach 再 sendCommand", async () => {
  calls.attach.length = 0;
  calls.send.length = 0;
  const r = await cdp(2, "Page.foo", { a: 1 });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(calls.attach, [2]);
  assert.deepEqual(calls.send, [{ tabId: 2, method: "Page.foo", params: { a: 1 } }]);
});

await check("cdp 遇 Detached 错误：清记录、重附、重发", async () => {
  calls.attach.length = 0;
  calls.send.length = 0;
  let first = true;
  sendImpl = async () => {
    if (first) {
      first = false;
      throw new Error("Detached while handling command");
    }
    return { retried: true };
  };
  const r = await cdp(3, "Input.foo");
  assert.deepEqual(r, { retried: true });
  assert.equal(calls.send.length, 2); // 失败一次 + 重试一次
  assert.ok(calls.attach.includes(3));
  sendImpl = async () => ({ ok: true });
});

await check("cdp 非 Detached 错误：直接抛出", async () => {
  sendImpl = async () => {
    throw new Error("SomeOtherError");
  };
  await assert.rejects(() => cdp(4, "Input.foo"), /SomeOtherError/);
  sendImpl = async () => ({ ok: true });
});

await check("onDetach 监听清除对应 tab 记录", async () => {
  await attachDebugger(7);
  assert.ok(debuggerAttached.has(7));
  detachListener({ tabId: 7 });
  assert.ok(!debuggerAttached.has(7));
});

console.log(`\nbg-cdp: ${passed} 项全部通过`);
