// src/bg/observe.js 纯 helper 的行为锁定测试（background.js 模块化重构安全网）。
// executeScreenshot/executeReadPage 依赖 chrome+CDP，此处覆盖可独立测试的纯函数。
// 运行：node browser-extension/tests/bg-observe.test.mjs
import assert from "node:assert/strict";

// observe.js 间接 import cdp.js（顶层注册 chrome.debugger.onDetach），需先注入最小 chrome mock。
globalThis.chrome = { debugger: { onDetach: { addListener() {} } } };
const { rewriteFrameRefsInContent, limitMergedPageContent, mergeReadSummaries } = await import(
  "../src/bg/observe.js"
);

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

// rewriteFrameRefsInContent：给 iframe 内 ref 加 frame 前缀
check("rewriteFrameRefsInContent 改写 [ref_n] 形式", () => {
  assert.equal(rewriteFrameRefsInContent("button [ref_5]", 3), "button [frame_3:ref_5]");
});
check("rewriteFrameRefsInContent 改写 ref=\"ref_n\" 形式", () => {
  assert.equal(rewriteFrameRefsInContent('x ref="ref_7"', 2), 'x ref="frame_2:ref_7"');
});
check("rewriteFrameRefsInContent 空内容安全", () => {
  assert.equal(rewriteFrameRefsInContent("", 1), "");
  assert.equal(rewriteFrameRefsInContent(null, 1), "");
});

// limitMergedPageContent：超长截断 + 提示
check("limitMergedPageContent 不超长时原样返回", () => {
  assert.equal(limitMergedPageContent("short", 100), "short");
  assert.equal(limitMergedPageContent("no limit", null), "no limit");
});
check("limitMergedPageContent 超长时按行截断并附提示", () => {
  const content = "line1\nline2\nline3longtail";
  const out = limitMergedPageContent(content, 8);
  assert.ok(out.startsWith("line1"));
  assert.ok(out.includes("truncated"));
  assert.ok(out.includes(String(content.length)));
});

// mergeReadSummaries：多 frame summary 合并
check("mergeReadSummaries 累加 interactive_count", () => {
  const m = mergeReadSummaries([{ interactive_count: 3 }, { interactive_count: 5 }]);
  assert.equal(m.interactive_count, 8);
});
check("mergeReadSummaries 布尔字段取或", () => {
  const m = mergeReadSummaries([{ has_iframe: false }, { has_iframe: true, page_busy: true }]);
  assert.equal(m.has_iframe, true);
  assert.equal(m.page_busy, true);
});
check("mergeReadSummaries 忽略空项、空数组返回基本结构", () => {
  const m = mergeReadSummaries([null, undefined]);
  assert.equal(m.interactive_count, 0);
  const empty = mergeReadSummaries([]);
  assert.equal(empty.interactive_count, 0);
});
check("mergeReadSummaries visible_options 去重并截断到 12", () => {
  const opts = Array.from({ length: 20 }, (_, i) => `opt${i}`);
  const m = mergeReadSummaries([{ visible_options: [...opts, "opt0"] }]);
  assert.ok(m.visible_options.length <= 12);
});
check("mergeReadSummaries 汇总 popup_summary", () => {
  const m = mergeReadSummaries([
    { popup_summary: { blocking_dialogs: 1, control_popups: 0 } },
    { popup_summary: { blocking_dialogs: 2, control_popups: 1 } },
  ]);
  assert.equal(m.popup_summary.blocking_dialogs, 3);
  assert.equal(m.popup_summary.control_popups, 1);
});
check("mergeReadSummaries 保留主 frame 的焦点与滚动上下文", () => {
  const main = {
    focused_editable: { label: "正文", role: "textbox", rect: "10,20,300x200" },
    scroll_top: 120,
    scroll_height: 2400,
    has_content_above: true,
    has_content_below: true,
  };
  const iframe = {
    focused_editable: null,
    scroll_top: 0,
    scroll_height: 300,
    has_content_above: false,
    has_content_below: false,
  };
  const m = mergeReadSummaries([iframe, main], main);
  assert.deepEqual(m.focused_editable, main.focused_editable);
  assert.equal(m.scroll_top, 120);
  assert.equal(m.scroll_height, 2400);
  assert.equal(m.has_content_above, true);
  assert.equal(m.has_content_below, true);
});

console.log(`\nbg-observe: ${passed} 项全部通过`);
