// 动作公共依赖：ref → 坐标解析、幻影光标移动。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// click/drag/scroll/upload/type 等动作共用。
import { sleep, parseFrameRef } from "../util.js";
import { updateCursor } from "../indicators.js";

/** 解析 ref 元素的可点击坐标（含上传按钮拦截、可见性/遮挡校验）。自包含注入脚本。 */
export async function getElementCoords(tabId, refId, options = {}) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (refId, options) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
      if (el.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor")) {
        return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
      }
      const fileInput = el.matches?.("input[type='file']")
        ? el
        : el.querySelector?.("input[type='file']");
      if (!options.allowFileInput && fileInput) {
        return {
          error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
          code: "native_dialog_not_supported",
        };
      }
      if (el.tagName?.toLowerCase() === "label") {
        const target = el.ownerDocument.getElementById(el.getAttribute("for") || "");
        if (!options.allowFileInput && target?.matches?.("input[type='file']")) {
          return {
            error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
            code: "native_dialog_not_supported",
          };
        }
      }
      const looksLikeUploadTrigger = (node) => {
        const text = (node.innerText || node.textContent || node.getAttribute?.("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim();
        const cls = String(node.className || "");
        const uploadRoot = node.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']");
        const hasFileInput = Boolean(node.matches?.("input[type='file']") || node.querySelector?.("input[type='file']"));
        const uploadText = /上传|附件|选择文件|选择附件|upload|file/i.test(text);
        return Boolean(hasFileInput || uploadText || (uploadRoot && uploadText) || (/upload/i.test(cls) && uploadText));
      };
      if (!options.allowFileInput && !el.matches?.("input[type='file']") && looksLikeUploadTrigger(el)) {
        const uploadRoot = el.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']") || el.parentElement;
        const nearbyInput = uploadRoot?.querySelector?.("input[type='file']") ||
          el.parentElement?.querySelector?.("input[type='file']");
        return {
          error: nearbyInput
            ? "该目标会打开系统原生文件选择框；请先 read 获取 upload_summary 的 file_input ref，再使用 upload --ref <file-input-ref> --path <path>"
            : "该目标看起来是上传触发按钮，但当前页面没有暴露可自动设置的 input[type=file]；不要点击系统文件框",
          code: "native_dialog_not_supported",
        };
      }

      el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth;
      if (!visible) {
        return {
          error: "Element " + refId + " is not visible or clickable. The ref may be stale; run read again.",
          code: "element_not_clickable",
        };
      }
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const left = clamp(rect.left, 1, window.innerWidth - 1);
      const right = clamp(rect.right, 1, window.innerWidth - 1);
      const top = clamp(rect.top, 1, window.innerHeight - 1);
      const bottom = clamp(rect.bottom, 1, window.innerHeight - 1);
      const xs = [0.5, 0.25, 0.75].map((p) => clamp(left + (right - left) * p, 1, window.innerWidth - 1));
      const ys = [0.5, 0.25, 0.75].map((p) => clamp(top + (bottom - top) * p, 1, window.innerHeight - 1));
      let hitControl = false;
      for (const y of ys) {
        for (const x of xs) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
            hitControl = true;
            continue;
          }
          if (hit && (hit === el || el.contains(hit) || hit.contains(el))) {
            return { x: Math.round(x), y: Math.round(y) };
          }
        }
      }

      return {
        error: hitControl
          ? "Element " + refId + " is obscured by browser-control UI. Run read again or retry after scrolling."
          : "Element " + refId + " is covered by another element. Run read again or choose a visible control.",
        code: hitControl ? "element_obscured_by_control_ui" : "element_not_clickable",
        suspected_control_overlay_misclick: hitControl || undefined,
      };
    },
    args: [refId, options],
  });
  return results[0]?.result || { error: "Script failed" };
}

/** 把幻影光标移到 ref 元素（失败时回退到 fallbackPoint）。 */
export async function moveCursorToRef(tabId, refId, fallbackPoint) {
  if (refId) {
    const coords = await getElementCoords(tabId, refId, { allowFileInput: true, visualOnly: true });
    if (!coords.error && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
      await updateCursor(tabId, coords.x, coords.y);
      await sleep(120);
      return coords;
    }
  }
  if (fallbackPoint && Number.isFinite(fallbackPoint.x) && Number.isFinite(fallbackPoint.y)) {
    await updateCursor(tabId, fallbackPoint.x, fallbackPoint.y);
    await sleep(120);
    return fallbackPoint;
  }
  return null;
}

/** 把光标移到上传触发控件（识别 ant/el upload 结构），失败回退到 ref。 */
export async function moveCursorToUploadTarget(tabId, refId) {
  if (!refId) return null;
  const parsed = parseFrameRef(refId);
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const root = window.__piElementMap[refId]?.deref();
        if (!root) return null;
        const isVisible = (node) => {
          if (!node || !(node instanceof Element)) return false;
          const style = window.getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0" &&
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth;
        };
        const textOf = (node) => String(node?.innerText || node?.textContent || node?.getAttribute?.("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim();
        const input = root.matches?.("input[type='file']") ? root : root.querySelector?.("input[type='file']");
        const candidates = [];
        if (input?.id) {
          const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
          if (label) candidates.push(label);
        }
        candidates.push(
          root.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']"),
          root.closest?.("label"),
          root.parentElement,
          ...Array.from((root.closest?.(".ant-upload-wrapper,.el-upload,[class*='upload']") || root.parentElement || document.body)
            .querySelectorAll?.("button,[role='button'],label,.ant-upload,.el-upload,[class*='upload']") || [])
        );
        const target = candidates
          .filter((node, index, arr) => node && arr.indexOf(node) === index)
          .find((node) => isVisible(node) && /上传|附件|选择文件|选择附件|upload|file/i.test(textOf(node) + " " + String(node.className || ""))) ||
          candidates.find(isVisible);
        if (!target) return null;
        target.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
        const rect = target.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          label: textOf(target),
        };
      },
      args: [parsed.refId],
    });
    const point = result?.[0]?.result;
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      await updateCursor(tabId, point.x, point.y);
      await sleep(120);
      return point;
    }
  } catch {}
  return moveCursorToRef(tabId, refId);
}

/** 把光标移到当前聚焦元素中心。 */
export async function moveCursorToFocusedElement(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      },
    });
    const point = result?.[0]?.result;
    if (point) await moveCursorToRef(tabId, "", point);
  } catch {}
}
