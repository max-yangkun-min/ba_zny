import { executeScript } from "../control.js";
import { sleep, parseFrameRef } from "../util.js";
import { attachDebugger, cdp } from "../cdp.js";
import { moveCursorToRef, moveCursorToFocusedElement } from "./cursor.js";
import { updateCursor } from "../indicators.js";

async function clearFocusedText(tabId) {
  let os = "";
  try {
    ({ os } = await chrome.runtime.getPlatformInfo());
  } catch {}
  const modifiers = os === "mac" ? 4 : 2;
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65,
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65,
  });
  await sleep(50);
}

export async function executeType(tabId, args) {
  if (args.ref_id) {
    await moveCursorToRef(tabId, args.ref_id);
    const parsed = parseFrameRef(args.ref_id);
    const result = await executeScript({
      target: { tabId, ...parsed.target },
      func: (refId, text, clearFirst) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };

        const behaviorEditable = (node) => {
          if (!node || node.nodeType !== 1) return false;
          if (
            node.disabled ||
            node.readOnly ||
            node.getAttribute?.("aria-disabled") === "true" ||
            node.getAttribute?.("aria-readonly") === "true"
          ) return false;
          if (node.getAttribute?.("contenteditable") === "false") return false;
          const tag = node.tagName?.toLowerCase?.() || "";
          if (tag === "textarea") return true;
          if (tag === "input") {
            const type = (node.getAttribute("type") || "text").toLowerCase();
            return !["hidden", "button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color"].includes(type);
          }
          const role = node.getAttribute?.("role");
          if (role === "textbox" || role === "searchbox") return true;
          if (node.getAttribute?.("aria-multiline") === "true") return true;
          if (node.isContentEditable) return true;
          return false;
        };
        const inSameRegion = (target, node) =>
          Boolean(node) && (node === target || Boolean(target.contains?.(node)) || Boolean(node.contains?.(target)));
        const labelOf = (node) =>
          (node?.getAttribute?.("aria-label") || node?.textContent || node?.tagName?.toLowerCase?.() || "")
            .replace(/\s+/g, " ").trim().slice(0, 60);
        const rectMid = (node) => {
          const rect = node.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        };

        const active = document.activeElement;
        const activeEditable = behaviorEditable(active);
        const inTarget = inSameRegion(el, active);

        if (activeEditable && inTarget) {
          return { success: true, useCdpInsertText: true, text, ...rectMid(active) };
        }
        if (activeEditable && !inTarget) {
          return {
            error: "聚焦位置不在目标区：当前光标在“" + labelOf(active) + "”，与目标 " + refId + " 不符；请先 click 目标位置再 type",
            code: "focus_target_mismatch",
            focused_label: labelOf(active),
          };
        }
        if (behaviorEditable(el)) {
          el.focus();
          return { success: true, useCdpInsertText: true, text, ...rectMid(el) };
        }
        const inner = el.querySelector?.('textarea, input, [contenteditable], [role="textbox"], [role="searchbox"]');
        if (inner && behaviorEditable(inner)) {
          if (inner instanceof HTMLInputElement || inner instanceof HTMLTextAreaElement) {
            const setter = Object.getOwnPropertyDescriptor(
              inner instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
              "value",
            )?.set;
            const newValue = clearFirst ? text : (inner.value || "") + text;
            if (setter) setter.call(inner, newValue); else inner.value = newValue;
            inner.dispatchEvent(new Event("input", { bubbles: true }));
            inner.dispatchEvent(new Event("change", { bubbles: true }));
            return { success: true, ...rectMid(inner) };
          }
          inner.focus();
          return { success: true, useCdpInsertText: true, text, ...rectMid(inner) };
        }
        return { error: "Element " + refId + " is not a text input", code: "not_text_input" };
      },
      args: [parsed.refId, args.text, args.clearFirst || false],
    });

    const res = result
      ?.map((item) => item.result)
      .find((item) => item?.success || item?.code !== "element_not_found") || result?.[0]?.result;
    if (res?.error) return res;
    if (res?.x !== undefined) await updateCursor(tabId, res.x, res.y);
    if (res?.useCdpInsertText) {
      await attachDebugger(tabId);
      if (args.clearFirst) {
        await clearFocusedText(tabId);
      }
      await cdp(tabId, "Input.insertText", { text: res.text || args.text || "" });
    }
    return { success: true };
  }

  await moveCursorToFocusedElement(tabId);
  if (args.clearFirst) {
    await clearFocusedText(tabId);
  }

  await cdp(tabId, "Input.insertText", { text: args.text });
  return { success: true };
}

export async function executeKey(tabId, args) {
  await moveCursorToFocusedElement(tabId);
  const keyMap = {
    "Enter": { code: "Enter", keyCode: 13 },
    "Tab": { code: "Tab", keyCode: 9 },
    "Escape": { code: "Escape", keyCode: 27 },
    "Backspace": { code: "Backspace", keyCode: 8 },
    "ArrowDown": { code: "ArrowDown", keyCode: 40 },
    "ArrowUp": { code: "ArrowUp", keyCode: 38 },
    "ArrowLeft": { code: "ArrowLeft", keyCode: 37 },
    "ArrowRight": { code: "ArrowRight", keyCode: 39 },
    "Home": { code: "Home", keyCode: 36 },
    "End": { code: "End", keyCode: 35 },
    "PageUp": { code: "PageUp", keyCode: 33 },
    "PageDown": { code: "PageDown", keyCode: 34 },
  };
  const key = args.key;
  const info = keyMap[key] || { code: `Key${key.toUpperCase()}`, keyCode: key.charCodeAt(0) };
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key, code: info.code, windowsVirtualKeyCode: info.keyCode
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key, code: info.code, windowsVirtualKeyCode: info.keyCode
  });
  return { success: true };
}
