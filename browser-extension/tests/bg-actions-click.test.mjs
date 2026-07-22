// src/bg/actions/click.js 的行为锁定测试（background.js 模块化重构安全网）。
// 注入脚本无法在 node 跑；覆盖坐标点击的编排：overlay 拦截、命中校验、CDP 派发、参数校验。
// 运行：node browser-extension/tests/bg-actions-click.test.mjs
import assert from "node:assert/strict";

let scriptQueue = []; // 每次 executeScript 依次返回
let cdpCalls = [];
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
  scripting: {
    executeScript: async () => (scriptQueue.length ? scriptQueue.shift() : [{ result: { ok: true } }]),
  },
  tabs: { sendMessage: async () => {} },
};

const { executeClick, rejectIfBladeOverlayAt } = await import("../src/bg/actions/click.js");

let passed = 0;
const check = async (name, fn) => {
  scriptQueue = [];
  cdpCalls = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};
const mouseEvents = () => cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent");

await check("缺 ref_id 与 x/y → 报错", async () => {
  const r = await executeClick(1, {});
  assert.deepEqual(r, { error: "click requires ref_id or x,y" });
});

await check("坐标落在控制层 → 拦截，不派发点击", async () => {
  scriptQueue = [[{ result: { error: "控制层", code: "blade_control_overlay" } }]];
  const r = await executeClick(1, { x: 10, y: 20 });
  assert.equal(r.code, "blade_control_overlay");
  assert.equal(mouseEvents().length, 0);
});

await check("坐标点击无 expected_text → 派发 3 个鼠标事件并成功", async () => {
  // 1) overlay 检查 ok  2) hitTestPoint 结果（无 expected_text 时不校验内容）
  scriptQueue = [
    [{ result: { ok: true } }],
    [{ result: { hit: { text: "按钮" }, clickable: { text: "按钮" } } }],
  ];
  const r = await executeClick(1, { x: 100, y: 200 });
  assert.equal(r.success, true);
  const evs = mouseEvents();
  assert.deepEqual(evs.map((e) => e.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(evs[1].params.x, 100);
  assert.equal(evs[1].params.y, 200);
});

await check("坐标点击 expected_text 不符 → 取消，不派发点击", async () => {
  scriptQueue = [
    [{ result: { ok: true } }],
    [{ result: { clickable: { is_actionable: true, text: "取消" } } }],
  ];
  const r = await executeClick(1, { x: 100, y: 200, expected_text: "发送" });
  assert.equal(r.code, "coordinate_target_mismatch");
  assert.equal(mouseEvents().length, 0);
});

await check("rejectIfBladeOverlayAt 透传脚本结果", async () => {
  scriptQueue = [[{ result: { error: "x", code: "blade_control_overlay" } }]];
  const r = await rejectIfBladeOverlayAt(1, 5, 5);
  assert.equal(r.code, "blade_control_overlay");
});

await check("ref 点击：元素瞬时不可交互 → 轮询重试而非甩回，随后派发（治 H1）", async () => {
  // getElementCoords 依次返回：淡入中不可命中(error) → 可交互坐标 → H5 复核坐标。
  scriptQueue = [
    [{ result: { error: "not clickable", code: "element_not_clickable" } }],
    [{ result: { x: 50, y: 60 } }],
    [{ result: { x: 50, y: 60 } }],
  ];
  const r = await executeClick(1, { ref_id: "ref_7" });
  assert.equal(r.success, true);
  const evs = mouseEvents();
  assert.deepEqual(evs.map((e) => e.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(evs[1].params.x, 50);
  assert.equal(evs[1].params.y, 60);
});

console.log(`\nbg-actions-click: ${passed} 项全部通过`);
