// WebSocket 连接层。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 本步先迁入自包含的 server binding 确认（bindAck）子系统；
// 传输原语（send/wsEndpoint/心跳）与连接状态持有者（conn）在后续步骤加入。

const BIND_ACK_TIMEOUT_MS = 10000;

/**
 * 等待 server register/bound 确认的挂起项。
 * key = `${tabId}:${sessionId}` -> { resolve, reject, timeoutId, promise }
 * Map 只做原地增删，可被其它模块 import 后直接操作。
 */
export const pendingBindAcks = new Map();

export function bindAckKey(tabId, sessionId) {
  return `${Number(tabId)}:${sessionId}`;
}

/** 返回等待 server 绑定确认的 Promise（超时自动 reject）。 */
export function waitForServerBinding(tabId, sessionId) {
  const key = bindAckKey(tabId, sessionId);
  const existing = pendingBindAcks.get(key);
  if (existing) return existing.promise;
  let resolveAck;
  let rejectAck;
  const promise = new Promise((resolve, reject) => {
    resolveAck = resolve;
    rejectAck = reject;
  });
  const timeoutId = setTimeout(() => {
    pendingBindAcks.delete(key);
    rejectAck(new Error("当前网页连接超时，请稍后重试"));
  }, BIND_ACK_TIMEOUT_MS);
  pendingBindAcks.set(key, { resolve: resolveAck, reject: rejectAck, timeoutId, promise });
  return promise;
}

/** server 已绑定：兑现对应挂起项。 */
export function resolveServerBinding(tabId, sessionId) {
  const pending = pendingBindAcks.get(bindAckKey(tabId, sessionId));
  if (!pending) return;
  clearTimeout(pending.timeoutId);
  pendingBindAcks.delete(bindAckKey(tabId, sessionId));
  pending.resolve();
}

/** 以 error 拒绝全部挂起项（如断线）。 */
export function rejectPendingBindAcks(error) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    clearTimeout(pending.timeoutId);
    pending.reject(error);
    pendingBindAcks.delete(key);
  }
}

/** 拒绝某 tab 的全部挂起项（如该 tab 解绑）。 */
export function rejectPendingBindAcksForTab(tabId) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    if (!key.startsWith(`${Number(tabId)}:`)) continue;
    clearTimeout(pending.timeoutId);
    pending.reject(new Error("当前网页连接已取消"));
    pendingBindAcks.delete(key);
  }
}
