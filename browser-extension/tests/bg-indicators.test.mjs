// src/bg/indicators.js 的行为锁定测试（background.js 模块化重构安全网）。
// 运行：node browser-extension/tests/bg-indicators.test.mjs
import assert from "node:assert/strict";

let sent = [];
let throwNext = false;
globalThis.chrome = {
  tabs: {
    sendMessage: async (tabId, message) => {
      if (throwNext) throw new Error("no receiver");
      sent.push({ tabId, message });
    },
  },
};

const ind = await import("../src/bg/indicators.js");

let passed = 0;
const check = async (name, fn) => {
  sent = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

const cases = [
  ["showIndicators", () => ind.showIndicators(1), { type: "SHOW_AGENT_INDICATORS" }],
  ["hideIndicators", () => ind.hideIndicators(1), { type: "HIDE_AGENT_INDICATORS" }],
  ["showStaticIndicator", () => ind.showStaticIndicator(1), { type: "SHOW_STATIC_INDICATOR" }],
  ["updateCursor", () => ind.updateCursor(1, 10, 20), { type: "UPDATE_PHANTOM_CURSOR", x: 10, y: 20 }],
  ["setCursorDragging", () => ind.setCursorDragging(1, true), { type: "SET_CURSOR_DRAGGING", dragging: true }],
  ["hideControlLayer", () => ind.hideControlLayer(1), { type: "HIDE_CONTROL_LAYER" }],
  ["showControlLayer", () => ind.showControlLayer(1), { type: "SHOW_CONTROL_LAYER" }],
  ["hideForToolUse", () => ind.hideForToolUse(1), { type: "HIDE_FOR_TOOL_USE" }],
  ["showAfterToolUse", () => ind.showAfterToolUse(1), { type: "SHOW_AFTER_TOOL_USE" }],
];

for (const [name, call, expected] of cases) {
  await check(`${name} 发送 ${expected.type}`, async () => {
    await call();
    assert.deepEqual(sent, [{ tabId: 1, message: expected }]);
  });
}

await check("setAgentIntent 正常发送并带 state", async () => {
  await ind.setAgentIntent(1, "点击中", "busy");
  assert.deepEqual(sent, [{ tabId: 1, message: { type: "SET_AGENT_INTENT", text: "点击中", state: "busy" } }]);
});
await check("setAgentIntent 缺 tabId/text 时不发送", async () => {
  await ind.setAgentIntent(0, "x");
  await ind.setAgentIntent(1, "");
  assert.deepEqual(sent, []);
});
await check("clearAgentIntent 缺 tabId 不发送", async () => {
  await ind.clearAgentIntent(0);
  assert.deepEqual(sent, []);
});
await check("clearAgentIntent 正常发送", async () => {
  await ind.clearAgentIntent(1);
  assert.deepEqual(sent, [{ tabId: 1, message: { type: "CLEAR_AGENT_INTENT" } }]);
});
await check("sendMessage 抛错被吞掉（不抛出）", async () => {
  throwNext = true;
  await ind.showIndicators(1); // 不应抛
  throwNext = false;
});

console.log(`\nbg-indicators: ${passed} 项全部通过`);
