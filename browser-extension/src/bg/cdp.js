// Chrome DevTools Protocol 附着与调用封装。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 5（CDP 调用超时）与需求 8（附着态校验 / already-attached 诊断）的落点。

/** 已附着 debugger 的 tabId 集合。Set 只做原地增删，可被其它模块 import 后直接操作。 */
export const debuggerAttached = new Set();

export async function attachDebugger(tabId) {
  if (debuggerAttached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  debuggerAttached.add(tabId);
}

export async function detachDebugger(tabId) {
  if (!debuggerAttached.has(tabId)) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
  debuggerAttached.delete(tabId);
}

export async function cdp(tabId, method, params = {}) {
  try {
    await attachDebugger(tabId);
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    // debugger 被 detach（比如页面导航），尝试重新 attach
    if (String(e).includes("Detached") || String(e).includes("not attached")) {
      debuggerAttached.delete(tabId);
      await attachDebugger(tabId);
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw e;
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) debuggerAttached.delete(source.tabId);
});
