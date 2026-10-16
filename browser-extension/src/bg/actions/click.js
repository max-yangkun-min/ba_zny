import { executeScript } from "../control.js";
import { sleep, waitFor, parseFrameRef } from "../util.js";
import { cdp } from "../cdp.js";
import { hideForToolUse, showAfterToolUse, updateCursor } from "../indicators.js";
import { getElementCoords } from "./cursor.js";
import { hitTestPoint, validateCoordinateClickTarget } from "../geometry.js";

const ACTIONABLE_TIMEOUT_MS = 4000;

async function resolveActionableCoords(tabId, refId, { timeout = ACTIONABLE_TIMEOUT_MS } = {}) {
  let last = null;
  const ok = await waitFor(async () => {
    const coords = await getElementCoords(tabId, refId);
    last = coords;
    return coords.error ? false : coords;
  }, { timeout, poll: 100 });
  return ok || last || { error: "元素在超时内未变为可交互", code: "element_not_actionable" };
}

export async function rejectIfBladeOverlayAt(tabId, x, y) {
  const result = await executeScript({
    target: { tabId },
    func: (x, y) => {
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
        return {
          error: "目标属于 Blade 浏览器控制层，不是网页业务内容",
          code: "blade_control_overlay",
        };
      }
      return { ok: true };
    },
    args: [x, y],
  });
  return result[0]?.result || { ok: true };
}

export async function executeClick(tabId, args) {
  if (!args.ref_id && args.x !== undefined && args.y !== undefined) {
    const overlay = await rejectIfBladeOverlayAt(tabId, args.x, args.y);
    if (overlay?.error) return overlay;
  }
  await hideForToolUse(tabId);
  let x, y;
  let coordinateHit = null;
  try {
    await sleep(50);
    if (args.ref_id) {
      const parsed = parseFrameRef(args.ref_id);
      if (parsed.target.frameIds) {
        const result = await executeScript({
          target: { tabId, ...parsed.target },
          func: (refId) => {
            const clickablePointForRef = (refId) => {
              const el = window.__piElementMap[refId]?.deref();
              if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
              if (el.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
                return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
              }
              const fileInput = el.matches?.("input[type='file']")
                ? el
                : el.querySelector?.("input[type='file']");
              if (fileInput) {
                return {
                  error: "该目标会打开系统原生文件选择框，user-browser 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
                  code: "native_dialog_not_supported",
                };
              }
              if (el.tagName?.toLowerCase() === "label") {
                const target = el.ownerDocument.getElementById(el.getAttribute("for") || "");
                if (target?.matches?.("input[type='file']")) {
                  return {
                    error: "该目标会打开系统原生文件选择框，user-browser 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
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
              if (!el.matches?.("input[type='file']") && looksLikeUploadTrigger(el)) {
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
              el.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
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
                    return { x, y };
                  }
                }
              }
              return {
                error: hitControl
                  ? "Element " + refId + " is obscured by user-browser UI. Run read again or retry after scrolling."
                  : "Element " + refId + " is covered by another element. Run read again or choose a visible control.",
                code: hitControl ? "element_obscured_by_control_ui" : "element_not_clickable",
                suspected_control_overlay_misclick: hitControl || undefined,
              };
            };
            const point = clickablePointForRef(refId);
            if (point.error) return point;
            const el = window.__piElementMap[refId]?.deref();
            const eventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: point.x,
              clientY: point.y,
              button: 0,
              buttons: 1,
            };
            const dispatchPointer = (type, buttons) => {
              const init = { ...eventInit, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons };
              if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent(type, init));
            };
            dispatchPointer("pointerover", 0);
            dispatchPointer("pointerenter", 0);
            el.dispatchEvent(new MouseEvent("mouseover", { ...eventInit, buttons: 0 }));
            el.dispatchEvent(new MouseEvent("mouseenter", { ...eventInit, buttons: 0 }));
            dispatchPointer("pointerdown", 1);
            el.dispatchEvent(new MouseEvent("mousedown", eventInit));
            dispatchPointer("pointerup", 0);
            el.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
            el.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
            return { success: true };
          },
          args: [parsed.refId],
        });
        const value = result[0]?.result;
        if (value?.error) return value;
        await sleep(500);
        return { success: true };
      }
      const coords = await resolveActionableCoords(tabId, args.ref_id);
      if (coords.error) return coords;
      x = coords.x; y = coords.y;
    } else if (args.x !== undefined && args.y !== undefined) {
      x = args.x; y = args.y;
      coordinateHit = await hitTestPoint(tabId, x, y);
      const coordinateGuard = validateCoordinateClickTarget(coordinateHit, args.expected_text);
      if (coordinateGuard) return coordinateGuard;
    } else {
      return { error: "click requires ref_id or x,y" };
    }

    await updateCursor(tabId, x, y);
    await sleep(200);

    if (args.ref_id) {
      const fresh = await getElementCoords(tabId, args.ref_id);
      if (!fresh.error && Number.isFinite(fresh.x) && Number.isFinite(fresh.y)) {
        if (fresh.x !== x || fresh.y !== y) {
          x = fresh.x;
          y = fresh.y;
          await updateCursor(tabId, x, y);
        }
      }
    } else {
      const recheck = await hitTestPoint(tabId, x, y);
      const guard = validateCoordinateClickTarget(recheck, args.expected_text);
      if (guard) return guard;
      coordinateHit = recheck;
    }

    try {
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x, y, button: "none", pointerType: "mouse"
      });
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse"
      });
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse"
      });
    } catch (e) {
      if (!String(e).includes("Detached") && !String(e).includes("not attached")) {
        throw e;
      }
    }

    await sleep(500);
    return {
      success: true,
      x,
      y,
      hit: coordinateHit?.clickable || coordinateHit?.hit || undefined,
      hit_test: coordinateHit || undefined,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}
