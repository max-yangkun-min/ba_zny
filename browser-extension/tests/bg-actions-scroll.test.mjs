// src/bg/actions/scroll.js 的行为锁定测试（background.js 模块化重构安全网）。
// 运行：node browser-extension/tests/bg-actions-scroll.test.mjs
import assert from "node:assert/strict";

let scriptCalls = [];
let scriptResult = [{ result: { success: true } }];
globalThis.chrome = {
  scripting: {
    executeScript: async (opts) => {
      scriptCalls.push(opts);
      return scriptResult;
    },
  },
  tabs: { sendMessage: async () => {} },
};

const { executeScroll } = await import("../src/bg/actions/scroll.js");

let passed = 0;
const check = async (name, fn) => {
  scriptCalls = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("无 ref → scrollBy，默认下滚 300px", async () => {
  const r = await executeScroll(1, {});
  assert.deepEqual(r, { success: true });
  const call = scriptCalls.at(-1);
  assert.deepEqual(call.args, [0, 300]);
});

await check("无 ref → 使用显式 x/y", async () => {
  await executeScroll(1, { x: 10, y: 500 });
  assert.deepEqual(scriptCalls.at(-1).args, [10, 500]);
});

await check("无 ref → pixels 作为 y 的兜底", async () => {
  await executeScroll(1, { pixels: 800 });
  assert.deepEqual(scriptCalls.at(-1).args, [0, 800]);
});

await check("有 ref → 注入 scrollIntoView，成功返回", async () => {
  scriptResult = [{ result: { success: true } }];
  const r = await executeScroll(1, { ref_id: "ref_3" });
  assert.deepEqual(r, { success: true });
  // 最后一次注入脚本传的是裸 ref
  assert.deepEqual(scriptCalls.at(-1).args, ["ref_3"]);
});

await check("有 ref → 元素不存在时透传错误", async () => {
  scriptResult = [{ result: { error: "Element ref_9 not found", code: "element_not_found" } }];
  const r = await executeScroll(1, { ref_id: "ref_9" });
  assert.equal(r.code, "element_not_found");
});

console.log(`\nbg-actions-scroll: ${passed} 项全部通过`);
