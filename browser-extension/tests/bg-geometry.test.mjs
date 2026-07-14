// src/bg/geometry.js 的行为锁定测试（background.js 模块化重构安全网）。
// 重点覆盖 validateCoordinateClickTarget（纯函数，需求 1 坐标点击命中护栏）。
// 运行：node browser-extension/tests/bg-geometry.test.mjs
import assert from "node:assert/strict";
import { validateCoordinateClickTarget } from "../src/bg/geometry.js";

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

console.log(`\nbg-geometry: ${passed} 项全部通过`);
