// src/bg/actions/cursor.js 的行为锁定测试（background.js 模块化重构安全网）。
// 注入脚本在页面内运行，无法在 node 执行；此处 mock executeScript 返回值，
// 验证 getElementCoords 取值与 moveCursorTo* 的编排逻辑（含 updateCursor 调用）。
// 运行：node browser-extension/tests/bg-actions-cursor.test.mjs
import assert from "node:assert/strict";

let scriptResult = [{ result: { x: 100, y: 200 } }];
let cursorCalls = [];
globalThis.chrome = {
  scripting: {
    executeScript: async () => scriptResult,
  },
  tabs: {
    sendMessage: async (tabId, message) => {
      if (message.type === "UPDATE_PHANTOM_CURSOR") cursorCalls.push({ tabId, x: message.x, y: message.y });
    },
  },
};

const { getElementCoords, moveCursorToRef, moveCursorToUploadTarget, moveCursorToFocusedElement } =
  await import("../src/bg/actions/cursor.js");

let passed = 0;
const check = async (name, fn) => {
  cursorCalls = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("getElementCoords 返回注入脚本结果", async () => {
  scriptResult = [{ result: { x: 30, y: 40 } }];
  const r = await getElementCoords(1, "ref_1");
  assert.deepEqual(r, { x: 30, y: 40 });
});

await check("getElementCoords 无结果时返回 Script failed", async () => {
  scriptResult = [{}];
  const r = await getElementCoords(1, "ref_1");
  assert.deepEqual(r, { error: "Script failed" });
});

await check("moveCursorToRef 命中坐标 → 更新光标并返回坐标", async () => {
  scriptResult = [{ result: { x: 55, y: 66 } }];
  const r = await moveCursorToRef(2, "ref_9");
  assert.deepEqual(r, { x: 55, y: 66 });
  assert.deepEqual(cursorCalls, [{ tabId: 2, x: 55, y: 66 }]);
});

await check("moveCursorToRef 坐标出错时回退 fallbackPoint", async () => {
  scriptResult = [{ result: { error: "not clickable", code: "element_not_clickable" } }];
  const r = await moveCursorToRef(2, "ref_9", { x: 7, y: 8 });
  assert.deepEqual(r, { x: 7, y: 8 });
  assert.deepEqual(cursorCalls, [{ tabId: 2, x: 7, y: 8 }]);
});

await check("moveCursorToRef 无 ref 无 fallback → null，不动光标", async () => {
  const r = await moveCursorToRef(2, "", null);
  assert.equal(r, null);
  assert.deepEqual(cursorCalls, []);
});

await check("moveCursorToUploadTarget 无 ref → null", async () => {
  const r = await moveCursorToUploadTarget(1, "");
  assert.equal(r, null);
});

await check("moveCursorToUploadTarget 命中上传控件 → 更新光标", async () => {
  scriptResult = [{ result: { x: 11, y: 22, label: "上传" } }];
  const r = await moveCursorToUploadTarget(3, "ref_5");
  assert.equal(r.x, 11);
  assert.equal(r.y, 22);
  assert.deepEqual(cursorCalls, [{ tabId: 3, x: 11, y: 22 }]);
});

await check("moveCursorToFocusedElement 有焦点 → 经 moveCursorToRef 更新光标", async () => {
  scriptResult = [{ result: { x: 90, y: 90 } }];
  await moveCursorToFocusedElement(4);
  assert.deepEqual(cursorCalls, [{ tabId: 4, x: 90, y: 90 }]);
});

console.log(`\nbg-actions-cursor: ${passed} 项全部通过`);
