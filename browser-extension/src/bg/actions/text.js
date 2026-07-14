// 动作：文本输入（type）与按键（key）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 4（富文本光标驱动输入）与需求 9（组合键）的落点。
import { sleep, parseFrameRef } from "../util.js";
import { attachDebugger, cdp } from "../cdp.js";
import { moveCursorToRef, moveCursorToFocusedElement } from "./cursor.js";
import { updateCursor } from "../indicators.js";

export async function executeType(tabId, args) {
  // 方案一：用注入脚本设置 value + dispatch 事件（兼容 React/Vue）
  if (args.ref_id) {
    await moveCursorToRef(tabId, args.ref_id);
    const parsed = parseFrameRef(args.ref_id);
    const result = await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId, text, clearFirst) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };

        const findTextTarget = (root) => {
          const isEditableElement = (node) => {
            if (!node || node.disabled || node.readOnly || node.getAttribute?.("aria-disabled") === "true") {
              return false;
            }
            if (node.getAttribute?.("contenteditable") === "false") return false;
            return true;
          };
          const isTextInput = (node) => {
            if (!isEditableElement(node)) return false;
            if (node instanceof HTMLTextAreaElement) return true;
            if (!(node instanceof HTMLInputElement)) return false;
            const type = (node.getAttribute("type") || "text").toLowerCase();
            return ![
              "hidden",
              "button",
              "submit",
              "reset",
              "checkbox",
              "radio",
              "file",
              "image",
              "range",
              "color",
            ].includes(type);
          };
          const isEditableNode = (node) =>
            isEditableElement(node) &&
            (node?.isContentEditable || node?.getAttribute?.("contenteditable") === "true");

          if (isTextInput(root) || isEditableNode(root)) return root;
          return Array.from(root.querySelectorAll?.(
            'textarea, input, [contenteditable="true"], .ProseMirror'
          ) || []).find((node) => isTextInput(node) || isEditableNode(node)) || root;
        };

        const target = findTextTarget(el);
        target.focus();
        const isEditable = target.isContentEditable || target.getAttribute("contenteditable") === "true";
        if (isEditable) {
          const selection = window.getSelection();
          if (clearFirst) {
            const range = document.createRange();
            range.selectNodeContents(target);
            selection.removeAllRanges();
            selection.addRange(range);
          } else {
            const range = document.createRange();
            range.selectNodeContents(target);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
          }

          const rect = target.getBoundingClientRect();
          return {
            success: true,
            useCdpInsertText: true,
            text,
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
          };
        }

        const nativeInputValueSetter =
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        const nativeTextareaValueSetter =
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;

        if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) {
          return { error: "Element " + refId + " is not a text input", code: "not_text_input" };
        }

        const setter = target instanceof HTMLTextAreaElement
          ? nativeTextareaValueSetter
          : nativeInputValueSetter;

        // 不带 clearFirst 时在原值后追加，与 CDP 输入路径的语义一致
        const newValue = clearFirst ? text : (target.value || "") + text;
        if (setter) {
          setter.call(target, newValue);
        } else {
          target.value = newValue;
        }

        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));

        const rect = target.getBoundingClientRect();
        return { success: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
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
      await cdp(tabId, "Input.insertText", { text: res.text || args.text || "" });
    }
    return { success: true };
  }

  // 无 ref_id 时用 CDP 直接输入（对已聚焦元素有效）
  await moveCursorToFocusedElement(tabId);
  if (args.clearFirst) {
    await cdp(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65
    });
    await cdp(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65
    });
    await sleep(50);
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
