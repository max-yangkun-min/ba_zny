import { assertControlAllowed, expectAgentInput } from "./control.js";
// Chrome DevTools Protocol 附着与调用封装。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 5（CDP 调用超时）与需求 8（附着态校验 / already-attached 诊断）的落点。
import { withTimeout } from "./util.js";

/** 单个 CDP 命令的默认超时上界（ms）。超时即视为页面挂起，主动 detach 解锁。 */
export const CDP_COMMAND_TIMEOUT_MS = 15000;

/** 构造带 command_timeout 诊断码的结构化错误。 */
function cdpTimeoutError(method) {
  const err = new Error(`command_timeout: CDP ${method} 超时（${CDP_COMMAND_TIMEOUT_MS}ms），已 detach 解锁`);
  err.code = "command_timeout";
  return err;
}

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

export async function cdp(tabId, method, params = {}, { timeout = CDP_COMMAND_TIMEOUT_MS } = {}) {
  assertControlAllowed(tabId);
  let timedOut = false;
  const dispatch = async () => {
    await attachDebugger(tabId);
    assertControlAllowed(tabId);
    const clearExpected = await expectAgentInput(tabId, method, params);
    try {
      assertControlAllowed(tabId);
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    } finally { await clearExpected(); }
  };
  const send = async () => {
    try { return await dispatch(); }
    catch (e) {
      // Navigation can detach the debugger; retry only while control is still granted.
      if (!timedOut && (String(e).includes("Detached") || String(e).includes("not attached"))) {
        debuggerAttached.delete(tabId);
        assertControlAllowed(tabId);
        return await dispatch();
      }
      throw e;
    }
  };
  // 加超时上界：页面挂起时主动 detach 解锁并返回 command_timeout，避免链路死锁（根因 D1）。
  const pending = send();
  pending.catch(() => {}); // 超时已拒绝后吞掉 send 的迟到拒绝，避免未处理 rejection
  return withTimeout(pending, timeout, {
    onTimeout: () => {
      timedOut = true;
      return detachDebugger(tabId);
    },
    timeoutError: cdpTimeoutError(method),
  });
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) debuggerAttached.delete(source.tabId);
});
