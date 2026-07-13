// background service worker 的无状态工具函数。
// 无 chrome / 无模块状态依赖，可在 node 中独立测试。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。

/** 延时 Promise。 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
