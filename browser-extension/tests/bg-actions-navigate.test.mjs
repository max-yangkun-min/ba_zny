// src/bg/actions/navigate.js 的行为锁定测试（background.js 模块化重构安全网）。
// 就绪判定改为轮询 tab.status=complete + document.readyState=complete（需求 5，替代盲 sleep）。
// 运行：node browser-extension/tests/bg-actions-navigate.test.mjs
import assert from "node:assert/strict";

// navigate.js 间接 import cdp.js（顶层注册 chrome.debugger.onDetach），需先注入 chrome mock。
let tabsUpdate = [];
let tabsCreate = [];
let getResult = { status: "complete", url: "https://final", title: "T" };
let readyState = "complete";
globalThis.chrome = {
  debugger: { onDetach: { addListener() {} }, detach: async () => {} },
  tabs: {
    update: async (tabId, info) => {
      tabsUpdate.push({ tabId, info });
    },
    create: async (info) => {
      tabsCreate.push(info);
      return { id: 42 };
    },
    get: async () => getResult,
  },
  scripting: {
    executeScript: async () => [{ result: readyState }],
  },
};

const { executeNavigate, executeNewTab } = await import("../src/bg/actions/navigate.js");

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("executeNavigate 无 url 报错", async () => {
  const r = await executeNavigate(1, {});
  assert.deepEqual(r, { error: "navigate requires url" });
});

await check("executeNavigate 更新 tab 并在就绪（status+readyState complete）后返回", async () => {
  tabsUpdate = [];
  getResult = { status: "complete", url: "https://x", title: "T" };
  readyState = "complete";
  const r = await executeNavigate(5, { url: "https://x" });
  assert.deepEqual(r, { success: true, url: "https://x", ready: true });
  assert.deepEqual(tabsUpdate, [{ tabId: 5, info: { url: "https://x" } }]);
});

await check("executeNewTab 创建并在就绪后返回新 tab 信息", async () => {
  tabsCreate = [];
  getResult = { status: "complete", url: "https://final", title: "标题" };
  readyState = "complete";
  const r = await executeNewTab({ url: "https://x" });
  assert.equal(r.success, true);
  assert.equal(r.tabId, 42);
  assert.equal(r.url, "https://final");
  assert.equal(r.title, "标题");
  assert.equal(r.ready, true);
  assert.deepEqual(tabsCreate, [{ url: "https://x", active: true }]);
});

await check("executeNewTab 无 url 时用 about:blank", async () => {
  tabsCreate = [];
  await executeNewTab({});
  assert.deepEqual(tabsCreate, [{ url: "about:blank", active: true }]);
});

await check("executeNewTab uses the opener window even when another window is focused", async () => {
  tabsCreate = [];
  getResult = { status: "complete", url: "https://final", title: "T", windowId: 9 };
  await executeNewTab({ tabId: 7, url: "https://x" });
  assert.deepEqual(tabsCreate, [{ url: "https://x", active: true, openerTabId: 7, windowId: 9 }]);
});

console.log(`\nbg-actions-navigate: ${passed} 项全部通过`);
