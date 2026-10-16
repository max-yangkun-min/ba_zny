
const BIND_ACK_TIMEOUT_MS = 10000;

export const pendingBindAcks = new Map();

export function bindAckKey(tabId, sessionId) {
  return `${Number(tabId)}:${sessionId}`;
}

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

export function resolveServerBinding(tabId, sessionId) {
  const pending = pendingBindAcks.get(bindAckKey(tabId, sessionId));
  if (!pending) return;
  clearTimeout(pending.timeoutId);
  pendingBindAcks.delete(bindAckKey(tabId, sessionId));
  pending.resolve();
}

export function rejectPendingBindAcks(error) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    clearTimeout(pending.timeoutId);
    pending.reject(error);
    pendingBindAcks.delete(key);
  }
}

export function rejectPendingBindAcksForTab(tabId) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    if (!key.startsWith(`${Number(tabId)}:`)) continue;
    clearTimeout(pending.timeoutId);
    pending.reject(new Error("当前网页连接已取消"));
    pendingBindAcks.delete(key);
  }
}
