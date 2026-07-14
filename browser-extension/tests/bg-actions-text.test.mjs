// src/bg/actions/text.js 的行为锁定测试（background.js 模块化重构安全网）。
// 注入脚本无法在 node 跑；覆盖 executeKey 的键映射与 executeType 无 ref 的 CDP 路径。
// 运行：node browser-extension/tests/bg-actions-text.test.mjs
import assert from "node:assert/strict";

let cdpCalls = [];
let scriptResult = [{ result: null }];
globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (target, method, params) => {
      cdpCalls.push({ method, params });
      return {};
    },
  },
  scripting: { executeScript: async () => scriptResult },
  tabs: { sendMessage: async () => {} },
};

const { executeType, executeKey } = await import("../src/bg/actions/text.js");

let passed = 0;
const check = async (name, fn) => {
  cdpCalls = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

const keyEvents = () => cdpCalls.filter((c) => c.method === "Input.dispatchKeyEvent");
const insertTexts = () => cdpCalls.filter((c) => c.method === "Input.insertText");

await check("executeKey Enter → keyDown+keyUp code=Enter keyCode=13", async () => {
  const r = await executeKey(1, { key: "Enter" });
  assert.deepEqual(r, { success: true });
  const evs = keyEvents();
  assert.equal(evs.length, 2);
  assert.equal(evs[0].params.type, "keyDown");
  assert.equal(evs[0].params.code, "Enter");
  assert.equal(evs[0].params.windowsVirtualKeyCode, 13);
  assert.equal(evs[1].params.type, "keyUp");
});

await check("executeKey 未映射键 → code=Key<大写> keyCode=charCode", async () => {
  await executeKey(1, { key: "x" });
  const evs = keyEvents();
  assert.equal(evs[0].params.code, "KeyX");
  assert.equal(evs[0].params.windowsVirtualKeyCode, "x".charCodeAt(0));
});

await check("executeType 无 ref → CDP insertText 输入文本", async () => {
  const r = await executeType(1, { text: "你好" });
  assert.deepEqual(r, { success: true });
  const ins = insertTexts();
  assert.equal(ins.length, 1);
  assert.equal(ins[0].params.text, "你好");
});

await check("executeType 无 ref + clearFirst → 先 Ctrl+A 再 insertText", async () => {
  await executeType(1, { text: "new", clearFirst: true });
  const evs = keyEvents();
  // Ctrl+A 的 keyDown/keyUp，modifiers=2
  assert.ok(evs.some((e) => e.params.code === "KeyA" && e.params.modifiers === 2));
  assert.equal(insertTexts()[0].params.text, "new");
});

console.log(`\nbg-actions-text: ${passed} 项全部通过`);
