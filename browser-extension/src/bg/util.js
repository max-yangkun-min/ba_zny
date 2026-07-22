// background service worker 的无状态工具函数。
// 无 chrome / 无模块状态依赖，可在 node 中独立测试。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。

/** 延时 Promise。 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 统一等待原语（需求 5，根因 A）：轮询 condition 直到其返回真值或超时，
 * 替换全链路硬编码 sleep（"睡固定时长冒充就绪"）。
 * - condition：同步或异步谓词；返回真值即达成（该真值原样返回，便于携带结果）。
 *   condition 抛错视为"未达成"继续轮询，不中断等待。
 * - 达成 → 返回 condition 的真值结果；超时 → 返回 null（调用方据此产出可诊断错误）。
 */
export async function waitFor(condition, { timeout = 3000, poll = 100, now = Date.now } = {}) {
  const start = now();
  for (;;) {
    let result;
    try {
      result = await condition();
    } catch {
      result = false;
    }
    if (result) return result;
    if (now() - start >= timeout) return null;
    await sleep(poll);
  }
}

/**
 * 给 Promise 加超时上界（需求 5 / 根因 D1：CDP 调用无超时会死锁）。
 * 超时后先跑 onTimeout（如 detach 恢复），再以 timeoutError 拒绝。
 */
export async function withTimeout(promise, ms, { onTimeout, timeoutError } = {}) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(async () => {
      try {
        await onTimeout?.();
      } catch {}
      reject(timeoutError || new Error("command_timeout"));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析可能带 frame 前缀的 ref。
 * "frame_3:ref_12" -> { refId: "ref_12", target: { frameIds: [3] } }
 * "ref_12"         -> { refId: "ref_12", target: {} }
 */
export function parseFrameRef(refId) {
  const match = /^frame_(\d+):(ref_\d+)$/.exec(refId || "");
  if (!match) return { refId, target: {} };
  return { refId: match[2], target: { frameIds: [Number(match[1])] } };
}

/** 该 URL 是否可被扩展控制（排除 chrome:// 等受限页）。 */
export function isControllableUrl(url) {
  if (!url) return false;
  const lower = String(url).toLowerCase();
  return !(
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("file://") ||
    lower.startsWith("devtools://")
  );
}

/** 页面是否仍在等待最终 URL（尚未导航到真实地址）。 */
export function isWaitingForFinalUrl(url) {
  return !url || String(url).toLowerCase() === "about:blank";
}
