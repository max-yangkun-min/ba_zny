// text-target.js 契约测试：光标驱动输入的目标判定 + 焦点守卫（需求 4）。
// 锁死"飞书式"回归：标题在前 + 自研 contenteditable 正文，click(正文)→type 命中正文、
// 焦点错位（聚焦标题却想输正文）返回 focus_target_mismatch。
// 运行：node browser-extension/tests/bg-text-target.test.mjs
import assert from "node:assert/strict";
import { behaviorEditable, classifyTypeTarget } from "../src/bg/actions/text-target.js";

// 轻量 DOM mock：只实现 behaviorEditable/classify 需要的接口。
function el({ tag = "div", attrs = {}, isContentEditable = false, disabled = false, readOnly = false, children = [] } = {}) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    disabled,
    readOnly,
    isContentEditable,
    _attrs: attrs,
    _children: children,
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
    },
    contains(other) {
      if (other === this) return true;
      return this._children.some((c) => c === other || (c.contains && c.contains(other)));
    },
  };
  return node;
}

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

// —— behaviorEditable：行为信号而非标签白名单 ——
check("behaviorEditable: textarea / text input 为真，checkbox/按钮为假", () => {
  assert.equal(behaviorEditable(el({ tag: "textarea" })), true);
  assert.equal(behaviorEditable(el({ tag: "input", attrs: { type: "text" } })), true);
  assert.equal(behaviorEditable(el({ tag: "input", attrs: { type: "checkbox" } })), false);
  assert.equal(behaviorEditable(el({ tag: "input", attrs: { type: "submit" } })), false);
});
check("behaviorEditable: role=textbox / aria-multiline / isContentEditable 为真", () => {
  assert.equal(behaviorEditable(el({ attrs: { role: "textbox" } })), true);
  assert.equal(behaviorEditable(el({ attrs: { "aria-multiline": "true" } })), true);
  assert.equal(behaviorEditable(el({ isContentEditable: true })), true); // 自研 contenteditable 正文
  assert.equal(behaviorEditable(el({})), false); // 普通 div
});
check("behaviorEditable: contenteditable=false / disabled / readonly 状态为假", () => {
  assert.equal(behaviorEditable(el({ isContentEditable: true, attrs: { contenteditable: "false" } })), false);
  assert.equal(behaviorEditable(el({ tag: "input", disabled: true })), false);
  assert.equal(behaviorEditable(el({ tag: "input", attrs: { "aria-disabled": "true" } })), false);
  assert.equal(behaviorEditable(el({ tag: "input", readOnly: true })), false);
  assert.equal(behaviorEditable(el({ attrs: { role: "textbox", "aria-readonly": "true" } })), false);
});

// —— classifyTypeTarget：飞书式场景 ——
// 页面结构：标题(可编辑) 与 正文(自研 contenteditable) 为兄弟，互不包含。
const title = el({ isContentEditable: true, attrs: { "aria-label": "标题" } });
const body = el({ isContentEditable: true, attrs: { "aria-label": "正文" } });

check("click(正文)→type：焦点落在正文（目标区）→ 光标处输入", () => {
  assert.deepEqual(classifyTypeTarget(body, body), { action: "insert_at_caret" });
});
check("焦点错位：想输正文却聚焦在标题 → focus_target_mismatch", () => {
  assert.deepEqual(classifyTypeTarget(body, title), { code: "focus_target_mismatch" });
});
check("无焦点：目标正文本身可编辑 → 聚焦目标后输入", () => {
  assert.deepEqual(classifyTypeTarget(body, null), { action: "focus_then_insert" });
});
check("焦点在目标子节点内也算命中目标区", () => {
  const inner = el({ isContentEditable: true });
  const target = el({ isContentEditable: true, children: [inner] });
  assert.deepEqual(classifyTypeTarget(target, inner), { action: "insert_at_caret" });
});

// —— 回归：标准控件 ——
check("标准 input 作目标、无焦点 → 聚焦目标后输入（非 mismatch）", () => {
  const input = el({ tag: "input", attrs: { type: "text" } });
  assert.deepEqual(classifyTypeTarget(input, null), { action: "focus_then_insert" });
});
check("目标是非可编辑包装层 → 兜底找内部输入框", () => {
  const wrapper = el({ tag: "div", children: [el({ tag: "input", attrs: { type: "text" } })] });
  assert.deepEqual(classifyTypeTarget(wrapper, null), { action: "native_fallback" });
});
check("目标不存在 → element_not_found", () => {
  assert.deepEqual(classifyTypeTarget(null, null), { code: "element_not_found" });
});

console.log(`\nbg-text-target: ${passed} 项全部通过`);
