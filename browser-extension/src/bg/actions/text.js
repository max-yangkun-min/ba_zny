import { executeScript } from "../control.js";
// 动作：文本输入（type）与按键（key）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 4（富文本光标驱动输入）与需求 9（组合键）的落点。
import { sleep, parseFrameRef } from "../util.js";
import { attachDebugger, cdp } from "../cdp.js";
import { moveCursorToRef, moveCursorToFocusedElement } from "./cursor.js";
import { updateCursor } from "../indicators.js";

async function clearFocusedText(tabId) {
  let os = "";
  try {
    ({ os } = await chrome.runtime.getPlatformInfo());
  } catch {}
  const modifiers = os === "mac" ? 4 : 2; // CDP: Ctrl=2, Meta=4
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65,
  });
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65,
  });
  await sleep(50);
}

export async function executeType(tabId, args) {
  // ref 路径：光标驱动输入模型（需求 4）。输入落点 = 当前光标/聚焦处，而非在 ref 内猜节点设值。
  // 决策逻辑（behaviorEditable / classifyTypeTarget）见 ./text-target.js，注入函数内联同一份逻辑，
  // 由 bg-text-target.test.mjs 锁死；改动务必两处同步。
  if (args.ref_id) {
    await moveCursorToRef(tabId, args.ref_id);
    const parsed = parseFrameRef(args.ref_id);
    const result = await executeScript({
      target: { tabId, ...parsed.target },
      func: (refId, text, clearFirst) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };

        // —— 与 ./text-target.js 同步的内联逻辑 ——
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

        // 1) 光标已落在目标区（click(正文)→type）→ 在光标处输入
        if (activeEditable && inTarget) {
          return { success: true, useCdpInsertText: true, text, ...rectMid(active) };
        }
        // 2) 焦点可编辑但不在目标区（想输正文却聚焦在标题）→ 焦点错位守卫
        if (activeEditable && !inTarget) {
          return {
            error: "聚焦位置不在目标区：当前光标在“" + labelOf(active) + "”，与目标 " + refId + " 不符；请先 click 目标位置再 type",
            code: "focus_target_mismatch",
            focused_label: labelOf(active),
          };
        }
        // 3) 目标本身可编辑 → 聚焦目标后在光标处输入
        if (behaviorEditable(el)) {
          el.focus();
          return { success: true, useCdpInsertText: true, text, ...rectMid(el) };
        }
        // 4) 兜底：目标非直接可编辑，找内部输入框（白名单降级为兜底）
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
      // clearFirst 走平台全选快捷键再输入，替代对目标节点 selectNodeContents（避免选错节点）
      if (args.clearFirst) {
        await clearFocusedText(tabId);
      }
      await cdp(tabId, "Input.insertText", { text: res.text || args.text || "" });
    }
    return { success: true };
  }

  // 无 ref_id：对当前聚焦元素直接 CDP 输入（光标落点即输入点）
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
