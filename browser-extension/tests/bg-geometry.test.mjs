// src/bg/geometry.js 的行为锁定测试（background.js 模块化重构安全网）。
// 重点覆盖 validateCoordinateClickTarget（纯函数，需求 1 坐标点击命中护栏）。
// 运行：node browser-extension/tests/bg-geometry.test.mjs
import assert from "node:assert/strict";
import { validateCoordinateClickTarget, computeDisplayedSize } from "../src/bg/geometry.js";

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

check("无 expected_text → 放行（返回 null）", () => {
  assert.equal(validateCoordinateClickTarget({ hit: {} }, ""), null);
  assert.equal(validateCoordinateClickTarget({ hit: {} }, null), null);
});

check("可点元素文本匹配 expected → 放行", () => {
  const hitTest = { clickable: { is_actionable: true, text: "发送", direct_text: "发送" } };
  assert.equal(validateCoordinateClickTarget(hitTest, "发送"), null);
});

check("命中非可点但文本匹配且非大容器 → 放行", () => {
  const hitTest = { clickable: null, hit: { text: "确定", is_large_container: false } };
  assert.equal(validateCoordinateClickTarget(hitTest, "确定"), null);
});

check("命中大容器且含 expected → coordinate_target_ambiguous", () => {
  const hitTest = { hit: { text: "外层容器 发送 更多", is_large_container: true } };
  const r = validateCoordinateClickTarget(hitTest, "发送");
  assert.equal(r.code, "coordinate_target_ambiguous");
  assert.equal(r.expected_text, "发送");
});

check("命中元素与 expected 不符 → coordinate_target_mismatch（带实际文本）", () => {
  const hitTest = { clickable: { is_actionable: true, text: "取消" } };
  const r = validateCoordinateClickTarget(hitTest, "发送");
  assert.equal(r.code, "coordinate_target_mismatch");
  assert.ok(r.error.includes("取消"));
  assert.ok(r.error.includes("发送"));
});

check("没命中任何可确认元素 → mismatch（无实际文本）", () => {
  const r = validateCoordinateClickTarget({ clickable: null, hit: null }, "发送");
  assert.equal(r.code, "coordinate_target_mismatch");
  assert.ok(r.error.includes("没有命中"));
});

check("expected 与实际互相包含也算匹配（双向 includes）", () => {
  const hitTest = { clickable: { is_actionable: true, aria_label: "发送消息" } };
  assert.equal(validateCoordinateClickTarget(hitTest, "发送"), null);
});

// computeDisplayedSize：viewport → displayed（最长边 ≤ maxEdge，等比）
check("viewport 最长边 ≤ maxEdge → 原样返回", () => {
  assert.deepEqual(computeDisplayedSize(1000, 800, 1280), { width: 1000, height: 800 });
  assert.deepEqual(computeDisplayedSize(1280, 720, 1280), { width: 1280, height: 720 });
});
check("宽度超限 → 按最长边等比压到 maxEdge", () => {
  // 1411x937：scale=1280/1411 → 1280x850
  assert.deepEqual(computeDisplayedSize(1411, 937, 1280), { width: 1280, height: 850 });
});
check("高度超限 → 按高度等比压到 maxEdge", () => {
  // 800x1600：scale=1280/1600 → 640x1280
  assert.deepEqual(computeDisplayedSize(800, 1600, 1280), { width: 640, height: 1280 });
});
check("DPR 不参与 displayed 计算（只看 viewport CSS 尺寸）", () => {
  // 无论物理像素多大，displayed 只由 viewport 决定
  assert.deepEqual(computeDisplayedSize(1411, 881, 1280), { width: 1280, height: 799 });
});
check("viewport 尺寸未知（0）→ 返回 0（调用方退回物理尺寸）", () => {
  assert.deepEqual(computeDisplayedSize(0, 0, 1280), { width: 0, height: 0 });
  assert.deepEqual(computeDisplayedSize(NaN, 800, 1280), { width: 0, height: 800 });
});
check("自定义 maxEdge", () => {
  assert.deepEqual(computeDisplayedSize(2000, 1000, 1000), { width: 1000, height: 500 });
});

console.log(`\nbg-geometry: ${passed} 项全部通过`);
