// src/bg/actions/form.js 的行为锁定测试（background.js 模块化重构安全网）。
// 注入脚本在页面内运行，无法在 node 执行；此处按注入函数源码路由 executeScript，
// 覆盖 select/fill/choose 的模块层编排：参数校验、错误透传、updateCursor、
// CDP insertText、跨帧候选查找与递归 ref 定位、校验失败等分支。
// 运行：node browser-extension/tests/bg-actions-form.test.mjs
import assert from "node:assert/strict";

let cdpCalls = [];
let cursorCalls = [];
let coordsResult = { x: 100, y: 200 }; // moveCursorTo* / getElementCoords
let selectResult = null;
let fillPrepareResult = null;
let fillVerifyResult = null;
let chooseResult = null;
let choiceCandidates = []; // findChoiceCandidatesInFrame 结果数组（含 frameId）

globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_target, method, params) => {
      cdpCalls.push({ method, params });
      return {};
    },
  },
  scripting: {
    executeScript: async ({ func }) => {
      const s = String(func);
      if (s.includes("assignRef")) return choiceCandidates; // findChoiceCandidatesInFrame
      if (s.includes("looksSelectable")) return [{ result: selectResult }];
      if (s.includes("useCdpInsertText")) return [{ result: fillPrepareResult }]; // fill prepare
      if (s.includes("semanticClickChoice")) return [{ result: chooseResult }]; // choose main
      if (s.includes("current_text") && s.includes("isEditableNode")) return [{ result: fillVerifyResult }];
      return [{ result: coordsResult }]; // 光标定位注入脚本
    },
  },
  tabs: {
    sendMessage: async (tabId, message) => {
      if (message.type === "UPDATE_PHANTOM_CURSOR") cursorCalls.push({ tabId, x: message.x, y: message.y });
    },
  },
};

const { executeSelect, executeFill, executeChoose } = await import("../src/bg/actions/form.js");

let passed = 0;
const check = async (name, fn) => {
  cdpCalls = [];
  cursorCalls = [];
  coordsResult = { x: 100, y: 200 };
  selectResult = fillPrepareResult = fillVerifyResult = chooseResult = null;
  choiceCandidates = [];
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

// ---- select ----

await check("select 缺 ref_id → 报错", async () => {
  const r = await executeSelect(1, {});
  assert.deepEqual(r, { error: "select requires ref_id", code: "element_not_found" });
});

await check("select 成功 → 透传结果并把光标移到目标", async () => {
  selectResult = { success: true, method: "native_select", selected: "B", value: "b", x: 50, y: 60 };
  const r = await executeSelect(1, { ref_id: "ref_1", option: "B" });
  assert.equal(r.success, true);
  assert.equal(r.method, "native_select");
  assert.deepEqual(cursorCalls.at(-1), { tabId: 1, x: 50, y: 60 });
});

await check("select 找不到选项 → 透传 option_not_found", async () => {
  selectResult = { error: "找不到选项：X", code: "option_not_found", available_options: [] };
  const r = await executeSelect(1, { ref_id: "ref_1", option: "X" });
  assert.equal(r.code, "option_not_found");
});

// ---- fill ----

await check("fill 缺 ref_id → 报错", async () => {
  const r = await executeFill(1, { text: "hi" });
  assert.deepEqual(r, { error: "fill requires ref_id", code: "element_not_found" });
});

await check("fill 缺 text → not_fillable", async () => {
  const r = await executeFill(1, { ref_id: "ref_1" });
  assert.equal(r.code, "not_fillable");
});

await check("fill 原生 value 填写并校验一致 → success", async () => {
  fillPrepareResult = { success: true, method: "value_fill", expected_text: "hello", filled_text_preview: "hello", x: 1, y: 2 };
  fillVerifyResult = { success: true, is_editable: false, current_text: "hello", filled_text_preview: "hello" };
  const r = await executeFill(1, { ref_id: "ref_1", text: "hello" });
  assert.equal(r.success, true);
  assert.equal(r.method, "value_fill");
  assert.equal(r.current_text, "hello");
  assert.equal(cdpCalls.filter((c) => c.method === "Input.insertText").length, 0);
});

await check("fill 富文本 contenteditable → 走 CDP insertText", async () => {
  fillPrepareResult = { success: true, useCdpInsertText: true, text: "富文本", expected_text: "富文本", is_editable: true, method: "editable_fill", x: 1, y: 2 };
  fillVerifyResult = { success: true, is_editable: true, current_text: "富文本" };
  const r = await executeFill(1, { ref_id: "ref_1", text: "富文本" });
  assert.equal(r.success, true);
  const insert = cdpCalls.find((c) => c.method === "Input.insertText");
  assert.ok(insert);
  assert.equal(insert.params.text, "富文本");
});

await check("fill 校验不一致 → fill_verification_failed", async () => {
  fillPrepareResult = { success: true, method: "value_fill", expected_text: "hello", x: 1, y: 2 };
  fillVerifyResult = { success: true, is_editable: false, current_text: "world" };
  const r = await executeFill(1, { ref_id: "ref_1", text: "hello" });
  assert.equal(r.code, "fill_verification_failed");
  assert.equal(r.expected_text, "hello");
  assert.equal(r.current_text, "world");
});

// ---- choose ----

await check("choose 无 ref_id 无 option → option_not_found", async () => {
  const r = await executeChoose(1, {});
  assert.deepEqual(r, { error: "choose requires ref_id or option", code: "option_not_found" });
});

await check("choose 带 ref_id 成功 → 透传并移动光标", async () => {
  chooseResult = { success: true, method: "radio_choice", selected: "A", x: 5, y: 6 };
  const r = await executeChoose(1, { ref_id: "ref_1" });
  assert.equal(r.success, true);
  assert.deepEqual(cursorCalls.at(-1), { tabId: 1, x: 5, y: 6 });
});

await check("choose 仅 option 命中唯一候选 → 递归按 ref 选择", async () => {
  choiceCandidates = [{ frameId: 0, result: { matches: [{ refId: "ref_9", text: "同意", role: "radio" }], available_options: [] } }];
  chooseResult = { success: true, method: "radio_choice", selected: "同意", x: 7, y: 8 };
  const r = await executeChoose(1, { option: "同意" });
  assert.equal(r.success, true);
  assert.equal(r.selected, "同意");
});

await check("choose 仅 option 无候选 → option_not_found", async () => {
  choiceCandidates = [{ frameId: 0, result: { matches: [], available_options: [{ index: 0, text: "别的" }] } }];
  const r = await executeChoose(1, { option: "缺失项" });
  assert.equal(r.code, "option_not_found");
});

await check("choose 仅 option 多候选 → ambiguous_option", async () => {
  choiceCandidates = [{ frameId: 0, result: { matches: [
    { refId: "ref_1", text: "选项", role: "radio" },
    { refId: "ref_2", text: "选项", role: "radio" },
  ], available_options: [] } }];
  const r = await executeChoose(1, { option: "选项" });
  assert.equal(r.code, "ambiguous_option");
});

console.log(`\nbg-actions-form: ${passed} 项全部通过`);
