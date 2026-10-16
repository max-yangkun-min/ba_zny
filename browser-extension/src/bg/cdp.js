import { assertControlAllowed, expectAgentInput } from "./control.js";
import { withTimeout } from "./util.js";

/** 单个 CDP 命令的默认超时上界（ms）。超时即视为页面挂起，主动 detach 解锁。 */
export const CDP_COMMAND_TIMEOUT_MS = 15000;

function cdpTimeoutError(method) {
  const err = new Error(`command_timeout: CDP ${method} 超时（${CDP_COMMAND_TIMEOUT_MS}ms），已 detach 解锁`);
  err.code = "command_timeout";
  return err;
}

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
  pending.catch(() => {});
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
