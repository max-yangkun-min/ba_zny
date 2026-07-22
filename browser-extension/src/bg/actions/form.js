// 动作：表单选择类交互——select（原生/自定义下拉、autocomplete 兜底）、
// fill（文本框/contenteditable 富文本，需求 4 富文本输入落点）、choose（单选/多选/评分/树/穿梭框等）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
import { sleep, parseFrameRef } from "../util.js";
import { cdp, attachDebugger } from "../cdp.js";
import { updateCursor } from "../indicators.js";
import { moveCursorToRef } from "./cursor.js";

export async function executeSelect(tabId, args) {
  if (!args.ref_id) return { error: "select requires ref_id", code: "element_not_found" };
  await moveCursorToRef(tabId, args.ref_id);
  const parsed = parseFrameRef(args.ref_id);
  const result = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: async (refId, selectorArgs) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };

      const textOf = (node) => (node?.innerText || node?.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      const normalize = (text) => String(text || "")
        .replace(/(\d)\s+(星|star|stars)/gi, "$1$2")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const isVisible = (node) => {
        if (!node || !(node instanceof Element)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0" &&
          rect.width > 0 &&
          rect.height > 0;
      };
      const optionLabel = (node) => {
        if (!node) return "";
        const aria = node.getAttribute?.("aria-label");
        return (aria && aria.trim()) || textOf(node) || node.getAttribute?.("value") || "";
      };
      const optionValue = (node) => node?.value ?? node?.getAttribute?.("value") ?? "";
      const summarize = (items) => items.map((item, index) => ({
        index,
        text: item.text,
        value: item.value,
        disabled: Boolean(item.disabled),
      })).slice(0, 20);
      const matchOption = (items) => {
        const enabled = items.filter((item) => !item.disabled);
        if (selectorArgs.value !== undefined && selectorArgs.value !== null) {
          return enabled.find((item) => String(item.value) === String(selectorArgs.value));
        }
        if (Number.isInteger(selectorArgs.index)) {
          return enabled.find((item) => item.index === selectorArgs.index) || null;
        }
        const wanted = normalize(selectorArgs.option);
        if (!wanted) return null;
        return enabled.find((item) => normalize(item.text) === wanted) ||
          enabled.find((item) => normalize(item.value) === wanted) ||
          enabled.find((item) => normalize(item.text).includes(wanted));
      };
      const dispatchPress = (target) => {
        const rect = target.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          button: 0,
          buttons: 1,
        };
        const dispatchPointer = (type, buttons) => {
          if (typeof PointerEvent !== "function") return;
          target.dispatchEvent(new PointerEvent(type, {
            ...eventInit,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
            buttons,
          }));
        };
        dispatchPointer("pointerover", 0);
        dispatchPointer("pointerenter", 0);
        target.dispatchEvent(new MouseEvent("mouseover", { ...eventInit, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("mouseenter", { ...eventInit, buttons: 0 }));
        dispatchPointer("pointerdown", 1);
        target.dispatchEvent(new MouseEvent("mousedown", eventInit));
        dispatchPointer("pointerup", 0);
        target.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
      };

      if (el instanceof HTMLSelectElement) {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") {
          return { error: "目标元素不可选择", code: "not_selectable" };
        }
        const previous = el.options[el.selectedIndex]?.textContent?.trim() || "";
        const items = Array.from(el.options).map((opt, index) => ({
          node: opt,
          index,
          text: opt.textContent?.trim() || "",
          value: opt.value,
          disabled: opt.disabled,
        }));
        const match = matchOption(items);
        if (!match) {
          return {
            error: "找不到选项：" + (selectorArgs.option || selectorArgs.value || selectorArgs.index),
            code: "option_not_found",
            available_options: summarize(items),
          };
        }
        el.selectedIndex = match.index;
        el.value = match.node.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        const rect = el.getBoundingClientRect();
        return {
          success: true,
          method: "native_select",
          previous,
          selected: match.text,
          value: match.value,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      }

      const looksSelectable = (node) => {
        const role = node.getAttribute?.("role") || "";
        const cls = node.className ? String(node.className).toLowerCase() : "";
        return ["combobox", "listbox", "button"].includes(role) ||
          node instanceof HTMLInputElement ||
          node.getAttribute?.("aria-haspopup") === "listbox" ||
          node.hasAttribute?.("aria-controls") ||
          node.hasAttribute?.("aria-expanded") ||
          /select|combo|dropdown|autocomplete/.test(cls);
      };
      if (!looksSelectable(el)) {
        return { error: "目标元素不是可选择控件", code: "not_selectable" };
      }

      el.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
      dispatchPress(el);

      const disabledOptionRoot = (node) => node.closest?.([
        "[disabled]",
        "[aria-disabled='true']",
        ".ant-select-item-option-disabled",
        ".rc-select-item-option-disabled",
        ".el-select-dropdown__item.is-disabled",
        ".select__option--is-disabled",
        "[data-disabled='true']",
      ].join(","));
      const selectors = [
        '[role="option"]',
        '[role="menuitem"]',
        '[data-radix-collection-item]',
        '.ant-select-item-option',
        '.ant-select-item-option-content',
        '.rc-select-item-option',
        '.el-autocomplete-suggestion li',
        '.el-select-dropdown__item',
        '.select__option',
      ].join(",");
      const computeItems = () => {
        const controlledIds = [
          ...(el.getAttribute("aria-controls") || "").split(/\s+/),
          ...(el.getAttribute("aria-owns") || "").split(/\s+/),
        ].filter(Boolean);
        const roots = controlledIds
          .map((id) => document.getElementById(id))
          .filter(Boolean);
        if (roots.length === 0) roots.push(document.body);
        const seen = new Set();
        const nodes = [];
        for (const root of roots) {
          for (const node of Array.from(root.querySelectorAll(selectors))) {
            if (seen.has(node) || !isVisible(node)) continue;
            seen.add(node);
            nodes.push(node);
          }
        }
        return nodes.map((node, index) => ({
          node,
          index,
          text: optionLabel(node),
          value: optionValue(node),
          disabled: node.getAttribute("aria-disabled") === "true" || node.hasAttribute("disabled") || Boolean(disabledOptionRoot(node)),
        })).filter((item) => item.text || item.value);
      };

      // 轮询到选项出现或超时（治 M4：慢菜单固定 sleep(250) 后选项未出现即误报 option_not_found）。
      let items = [];
      let match = null;
      const optionDeadline = Date.now() + 2000;
      for (;;) {
        items = computeItems();
        match = matchOption(items);
        if (match) break;
        if (Date.now() >= optionDeadline) break;
        await sleep(50);
      }

      if (!match) {
        const textTarget = el.matches?.("input,textarea,[contenteditable='true']")
          ? el
          : el.querySelector?.("input,textarea,[contenteditable='true']");
        if (textTarget && selectorArgs.option) {
          textTarget.focus();
          if ("value" in textTarget) {
            const disabledFallbackRoot = textTarget.closest?.([
              "[disabled]",
              "[readonly]",
              "[aria-disabled='true']",
              "[data-disabled='true']",
              ".ant-select-disabled",
              ".rc-select-disabled",
              ".el-select.is-disabled",
              ".is-disabled",
            ].join(","));
            if (
              textTarget.disabled ||
              textTarget.readOnly ||
              textTarget.getAttribute?.("aria-disabled") === "true" ||
              Boolean(disabledFallbackRoot)
            ) {
              return { error: "目标 autocomplete 输入控件不可编辑", code: "not_selectable" };
            }
            const rect = textTarget.getBoundingClientRect();
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
            const nativeTextareaValueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
            const setter = textTarget instanceof HTMLTextAreaElement
              ? nativeTextareaValueSetter
              : nativeInputValueSetter;
            if (setter) {
              setter.call(textTarget, selectorArgs.option);
            } else {
              textTarget.value = selectorArgs.option;
            }
            textTarget.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: selectorArgs.option }));
            textTarget.dispatchEvent(new Event("change", { bubbles: true }));
            textTarget.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", code: "Enter" }));
            textTarget.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter", code: "Enter" }));
            await sleep(250);
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const currentValue = String(textTarget.value || "");
            if (normalize(currentValue) !== normalize(selectorArgs.option)) {
              return {
                error: "autocomplete fallback 未生效：" + selectorArgs.option,
                code: "autocomplete_verification_failed",
                expected: selectorArgs.option,
                current_value: currentValue,
              };
            }
            return {
              success: true,
              method: "autocomplete_value_fallback",
              selected: selectorArgs.option,
              current_value: currentValue,
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              warning: "候选项 ref 不可用，已直接设置 autocomplete 输入值并触发 change/Enter",
            };
          }
        }
        return {
          error: "找不到选项：" + (selectorArgs.option || selectorArgs.value || selectorArgs.index),
          code: "option_not_found",
          available_options: summarize(items),
        };
      }
      match.node.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
      const rect = match.node.getBoundingClientRect();
      dispatchPress(match.node);
      await sleep(250);
      return {
        success: true,
        method: "custom_select",
        selected: match.text,
        value: match.value,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    },
    args: [parsed.refId, { option: args.option, value: args.value, index: args.index }],
  });
  const res = result?.[0]?.result;
  if (res?.error) return res;
  if (res?.x !== undefined) await updateCursor(tabId, res.x, res.y);
  return res || { error: "select failed" };
}

export async function executeFill(tabId, args) {
  if (!args.ref_id) return { error: "fill requires ref_id", code: "element_not_found" };
  if (args.text === undefined || args.text === null) return { error: "fill requires text", code: "not_fillable" };
  await moveCursorToRef(tabId, args.ref_id);

  const parsed = parseFrameRef(args.ref_id);
  const scriptArgs = [parsed.refId, String(args.text), Boolean(args.append)];
  const prepare = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId, text, append) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };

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
      const findTextTarget = (root) => {
        if (isTextInput(root) || isEditableNode(root)) return root;
        return Array.from(root.querySelectorAll?.(
          'textarea, input, [contenteditable="true"], .ProseMirror'
        ) || []).find((node) => isTextInput(node) || isEditableNode(node)) || null;
      };
      const previewOf = (node) => {
        if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
          return node.value || "";
        }
        return (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
      };

      const target = findTextTarget(el);
      if (!target) return { error: "目标元素不是可填写输入框", code: "not_fillable" };
      target.focus();

      const isEditable = isEditableNode(target);
      if (isEditable) {
        const expectedText = append ? previewOf(target) + text : text;
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(target);
        if (append) {
          range.collapse(false);
        }
        selection.removeAllRanges();
        selection.addRange(range);
        const rect = target.getBoundingClientRect();
        return {
          success: true,
          useCdpInsertText: true,
          text,
          expected_text: expectedText,
          is_editable: true,
          method: "editable_fill",
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      }

      if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) {
        return { error: "目标元素不是文本输入框", code: "not_text_input" };
      }

      const nativeInputValueSetter =
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      const nativeTextareaValueSetter =
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      const setter = target instanceof HTMLTextAreaElement
        ? nativeTextareaValueSetter
        : nativeInputValueSetter;
      const nextValue = append ? (target.value || "") + text : text;
      if (setter) {
        setter.call(target, nextValue);
      } else {
        target.value = nextValue;
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      const rect = target.getBoundingClientRect();
      return {
        success: true,
        method: "value_fill",
        expected_text: nextValue,
        filled_text_preview: previewOf(target),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    },
    args: scriptArgs,
  });

  const prepared = prepare
    ?.map((item) => item.result)
    .find((item) => item?.success || item?.code !== "element_not_found") || prepare?.[0]?.result;
  if (prepared?.error) return prepared;
  if (!prepared?.success) return { error: "fill failed", code: "not_fillable" };
  if (prepared.x !== undefined) await updateCursor(tabId, prepared.x, prepared.y);
  if (prepared.useCdpInsertText) {
    await attachDebugger(tabId);
    await cdp(tabId, "Input.insertText", { text: prepared.text || String(args.text) });
    await sleep(100);
  }

  const verify = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
      const isEditableElement = (node) => {
        if (!node || node.disabled || node.readOnly || node.getAttribute?.("aria-disabled") === "true") {
          return false;
        }
        if (node.getAttribute?.("contenteditable") === "false") return false;
        return true;
      };
      const isTextInput = (node) => (node instanceof HTMLTextAreaElement && isEditableElement(node)) ||
        (node instanceof HTMLInputElement &&
          isEditableElement(node) &&
          ![
            "hidden", "button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color",
          ].includes((node.getAttribute("type") || "text").toLowerCase()));
      const isEditableNode = (node) =>
        isEditableElement(node) &&
        (node?.isContentEditable || node?.getAttribute?.("contenteditable") === "true");
      const target = isTextInput(el) || isEditableNode(el)
        ? el
        : Array.from(el.querySelectorAll?.(
          'textarea, input, [contenteditable="true"], .ProseMirror'
        ) || []).find((node) => isTextInput(node) || isEditableNode(node));
      if (!target) return { error: "目标元素不是可填写输入框", code: "not_fillable" };
      const currentText = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
        ? target.value || ""
        : (target.innerText || target.textContent || "").replace(/\s+/g, " ").trim();
      return {
        success: true,
        is_editable: isEditableNode(target),
        current_text: currentText,
        filled_text_preview: currentText,
      };
    },
    args: [parsed.refId],
  });
  const verified = verify?.[0]?.result;
  if (verified?.error) return verified;
  const currentText = verified?.current_text || "";
  const expectedText = prepared.expected_text ?? String(args.text);
  const normalizeEditableText = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const matchesExpected = prepared.is_editable || verified?.is_editable
    ? normalizeEditableText(currentText) === normalizeEditableText(expectedText)
    : currentText === expectedText;
  if (!matchesExpected) {
    return {
      error: "填写未生效：目标当前内容与期望不一致",
      code: "fill_verification_failed",
      expected_text: expectedText,
      current_text: currentText,
      filled_text_preview: currentText,
    };
  }
  return {
    success: true,
    method: prepared.method || "fill",
    current_text: currentText,
    filled_text_preview: verified?.filled_text_preview || prepared.filled_text_preview || "",
  };
}

export async function executeChoose(tabId, args) {
  if (!args.ref_id && !args.option) {
    return { error: "choose requires ref_id or option", code: "option_not_found" };
  }
  if (!args.ref_id && args.option) {
    const candidates = await findChoiceCandidatesAcrossFrames(tabId, args.option);
    if (candidates.error) return candidates;
    if (candidates.matches.length === 0) {
      return {
        error: "找不到选项：" + args.option,
        code: "option_not_found",
        available_options: candidates.available_options,
      };
    }
    if (candidates.matches.length > 1) {
      return {
        error: "找到多个匹配选项：" + args.option,
        code: "ambiguous_option",
        available_options: candidates.matches.map((item, index) => ({
          index,
          text: item.text,
          role: item.role,
        })).slice(0, 20),
      };
    }
    const match = candidates.matches[0];
    const scopedRef = match.frameId === 0 ? match.refId : `frame_${match.frameId}:${match.refId}`;
    return executeChoose(tabId, { ...args, ref_id: scopedRef, option: undefined });
  }
  const parsed = parseFrameRef(args.ref_id || "");
  await moveCursorToRef(tabId, args.ref_id);
  const target = parsed.target.frameIds ? { tabId, ...parsed.target } : { tabId };
  const result = await chrome.scripting.executeScript({
    target,
    func: async (refId, optionText) => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const normalize = (text) => String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
      const textOf = (node) => (node?.innerText || node?.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      const labelOf = (node) => {
        if (!node) return "";
        const ratingValue = ratingValueOf(node);
        if (ratingValue) return `${ratingValue} 星`;
        const aria = node.getAttribute?.("aria-label");
        if (aria && aria.trim()) return aria.trim();
        const labelledBy = node.getAttribute?.("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent || "")
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          if (text) return text;
        }
        if (node.id) {
          const label = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
          if (label) return textOf(label);
        }
        const wrappingLabel = node.closest?.("label");
        if (wrappingLabel) return textOf(wrappingLabel);
        return textOf(node) || node.getAttribute?.("value") || node.getAttribute?.("title") || "";
      };
      const ratingValueOf = (node) => {
        if (!node || !(node instanceof Element)) return "";
        const item = node.closest?.(".ant-rate-star,.el-rate__item,[role='radio']");
        const root = item?.closest?.(".ant-rate,.el-rate,[role='radiogroup']");
        if (!item || !root || !isVisible(item)) return "";
        const rootText = String(root.getAttribute("aria-label") || root.innerText || root.textContent || root.className || "");
        if (!root.matches?.(".ant-rate,.el-rate") && !/评分|星级|rating|rate/i.test(rootText)) return "";
        const items = Array.from(root.querySelectorAll(".ant-rate-star,.el-rate__item,[role='radio']"))
          .filter(isVisible);
        const index = items.indexOf(item);
        return index >= 0 ? String(index + 1) : "";
      };
      const isVisible = (node) => {
        if (!node || !(node instanceof Element)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0" &&
          rect.width > 0 &&
          rect.height > 0;
      };
      const isDisabled = (node) => Boolean(
        node?.disabled ||
        node?.getAttribute?.("aria-disabled") === "true" ||
        node?.closest?.("[aria-disabled='true']")
      );
      const isChoice = (node) => {
        if (!node || !(node instanceof Element) || !isVisible(node) || isDisabled(node)) return false;
        if (node instanceof HTMLInputElement) {
          return ["radio", "checkbox"].includes((node.type || "").toLowerCase());
        }
        const role = node.getAttribute("role") || "";
        if (["radio", "checkbox", "option", "menuitemradio", "menuitemcheckbox"].includes(role)) return true;
        if (node.hasAttribute("aria-checked") || node.hasAttribute("aria-selected") || node.hasAttribute("aria-pressed")) return true;
        if (node instanceof HTMLButtonElement || node.tagName === "BUTTON" || node.closest("button") === node) {
          return Boolean(labelOf(node));
        }
        const cls = String(node.className || "").toLowerCase();
        return /card|option|choice|selectable|rate-star|rate__item/.test(cls) && Boolean(labelOf(node));
      };
      const isSemanticClickableChoice = (node) => {
        if (!node || !(node instanceof Element) || !isVisible(node) || isDisabled(node)) return false;
        if (isChoice(node)) return true;
        if (!labelOf(node)) return false;
        if (node instanceof HTMLLabelElement) return true;
        const role = node.getAttribute("role") || "";
        if (["treeitem", "menuitem", "option"].includes(role)) return true;
        const cls = String(node.className || "").toLowerCase();
        return /tree-node|treeitem|cascader|transfer.*item|transfer-panel__item|list-content-item|select-item|option|dropdown__item|radio|checkbox|segmented|rate/.test(cls);
      };
      const choiceState = (node) => {
        if (node instanceof HTMLInputElement) return Boolean(node.checked);
        for (const attr of ["aria-checked", "aria-selected", "aria-pressed"]) {
          const value = node.getAttribute?.(attr);
          if (value === "true") return true;
          if (value === "false") return false;
        }
        return null;
      };
      const dispatchPress = (target) => {
        const rect = target.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          button: 0,
          buttons: 1,
        };
        const dispatchPointer = (type, buttons) => {
          if (typeof PointerEvent !== "function") return;
          target.dispatchEvent(new PointerEvent(type, {
            ...eventInit,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
            buttons,
          }));
        };
        dispatchPointer("pointerover", 0);
        dispatchPointer("pointerenter", 0);
        target.dispatchEvent(new MouseEvent("mouseover", { ...eventInit, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("mouseenter", { ...eventInit, buttons: 0 }));
        dispatchPointer("pointerdown", 1);
        target.dispatchEvent(new MouseEvent("mousedown", eventInit));
        dispatchPointer("pointerup", 0);
        target.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
      };
      const choiceMethod = (node) => node instanceof HTMLInputElement
        ? `${node.type}_choice`
        : (node.getAttribute("role") ? `${node.getAttribute("role")}_choice` : "click_choice");
      const clickChoice = async (node) => {
        const before = choiceState(node);
        const selected = labelOf(node);
        if (before === true) {
          return {
            success: true,
            method: choiceMethod(node),
            label: selected,
            selected,
            checked: true,
            changed: false,
          };
        }
        node.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
        let target = node;
        if (node instanceof HTMLInputElement && node.id) {
          const label = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
          if (label && isVisible(label)) {
            target = label;
          }
        } else if (node instanceof HTMLLabelElement) {
          target = node;
        }
        const rect = target.getBoundingClientRect();
        dispatchPress(target);
        await sleep(150);
        const after = choiceState(node);
        if (after === false) {
          return { error: "选项未生效：" + selected, code: "not_selectable" };
        }
        return {
          success: true,
          method: choiceMethod(node),
          label: selected,
          selected,
          checked: after === null ? undefined : after,
          changed: before === null || after === null ? undefined : before !== after,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      };
      const semanticClickChoice = async (node) => {
        const selected = labelOf(node);
        node.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
        const before = choiceState(node);
        const rect = node.getBoundingClientRect();
        dispatchPress(node);
        await sleep(150);
        const after = choiceState(node);
        return {
          success: true,
          method: "semantic_click_choice",
          label: selected,
          selected,
          checked: after === null ? undefined : after,
          changed: before === null || after === null ? undefined : before !== after,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          warning: after === null ? "已按可见选项节点点击；请 fresh read 验证业务状态" : undefined,
        };
      };
      const summarize = (items) => items.map((item, index) => ({
        index,
        text: item.label,
        role: item.role,
      })).slice(0, 20);

      const root = refId ? window.__piElementMap[refId]?.deref() : document.body;
      if (refId && !root) {
        return { error: "Element " + refId + " not found", code: "element_not_found" };
      }
      if (isChoice(root)) {
        if (!optionText) return clickChoice(root);
        const rootLabel = labelOf(root);
        const wanted = normalize(optionText);
        if (normalize(rootLabel) === wanted || normalize(rootLabel).includes(wanted)) {
          return clickChoice(root);
        }
        return {
          error: "找不到选项：" + optionText,
          code: "option_not_found",
          available_options: [{ index: 0, text: rootLabel, role: root.getAttribute("role") || root.tagName.toLowerCase() }],
        };
      }
      if (refId && !optionText && isSemanticClickableChoice(root)) {
        return semanticClickChoice(root);
      }

      const scope = root instanceof Element ? root : document.body;
      const selector = [
        'input[type="radio"]',
        'input[type="checkbox"]',
        '[role="radio"]',
        '[role="checkbox"]',
        '[role="option"]',
        '[role="menuitemradio"]',
        '[role="menuitemcheckbox"]',
        '[aria-checked]',
        '[aria-selected]',
        '[aria-pressed]',
        'button',
        'label',
        '[role="treeitem"]',
        '[role="menuitem"]',
        '.el-tree-node__content',
        '.ant-tree-treenode',
        '.el-cascader-node',
        '.ant-cascader-menu-item',
        '.ant-cascader-menu-item-content',
        '.el-transfer-panel__item',
        '.ant-transfer-list-content-item',
        '.el-select-dropdown__item',
        '.ant-rate-star',
        '.el-rate__item',
        '.option',
        '.choice',
        '.selectable',
        '[class*="card"]',
      ].join(",");
      const seen = new Set();
      const candidates = [];
      for (const node of Array.from(scope.querySelectorAll(selector))) {
        const choiceNode = isChoice(node)
          ? node
          : (node instanceof HTMLLabelElement
            ? (node.control || node.querySelector('input[type="radio"], input[type="checkbox"]') || node)
            : node);
        if (isDisabled(node) || (!isChoice(choiceNode) && !isSemanticClickableChoice(choiceNode)) || seen.has(choiceNode)) continue;
        seen.add(choiceNode);
        candidates.push({
          node: choiceNode,
          label: labelOf(choiceNode),
          role: choiceNode.getAttribute("role") || choiceNode.tagName.toLowerCase(),
        });
      }
      const wanted = normalize(optionText);
      const matches = wanted
        ? candidates.filter((item) => normalize(item.label) === wanted)
        : candidates;
      const looseMatches = wanted && matches.length === 0
        ? candidates.filter((item) => normalize(item.label).includes(wanted))
        : matches;
      if (looseMatches.length === 0) {
        return {
          error: "找不到选项：" + optionText,
          code: "option_not_found",
          available_options: summarize(candidates),
        };
      }
      if (looseMatches.length > 1) {
        return {
          error: "找到多个匹配选项：" + optionText,
          code: "ambiguous_option",
          available_options: summarize(looseMatches),
        };
      }
      return isChoice(looseMatches[0].node)
        ? clickChoice(looseMatches[0].node)
        : semanticClickChoice(looseMatches[0].node);
    },
    args: [parsed.refId || "", args.option || ""],
  });
  const res = result?.[0]?.result;
  if (res?.error) return res;
  if (res?.x !== undefined) await updateCursor(tabId, res.x, res.y);
  return res || { error: "choose failed", code: "option_not_found" };
}

async function findChoiceCandidatesAcrossFrames(tabId, optionText) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: findChoiceCandidatesInFrame,
      args: [optionText],
    });
  } catch {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: findChoiceCandidatesInFrame,
      args: [optionText],
    });
  }
  const matches = [];
  const available = [];
  for (const item of results || []) {
    const frameId = item.frameId ?? 0;
    const result = item.result || {};
    for (const match of result.matches || []) {
      matches.push({ ...match, frameId });
    }
    for (const option of result.available_options || []) {
      available.push(option);
    }
  }
  return {
    matches,
    available_options: available.slice(0, 20),
  };
}

function findChoiceCandidatesInFrame(optionText) {
  const normalize = (text) => String(text || "")
    .replace(/(\d)\s+(星|star|stars)/gi, "$1$2")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const textOf = (node) => (node?.innerText || node?.textContent || "")
    .replace(/\s+/g, " ")
    .trim();
  const isVisible = (node) => {
    if (!node || !(node instanceof Element)) return false;
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0" &&
      rect.width > 0 &&
      rect.height > 0;
  };
  const isDisabled = (node) => Boolean(
    node?.disabled ||
    node?.getAttribute?.("aria-disabled") === "true" ||
    node?.closest?.("[aria-disabled='true']")
  );
  const labelOf = (node) => {
    if (!node) return "";
    const ratingValue = ratingValueOf(node);
    if (ratingValue) return `${ratingValue} 星`;
    const aria = node.getAttribute?.("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = node.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) return text;
    }
    if (node.id) {
      const label = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
      if (label) return textOf(label);
    }
    const wrappingLabel = node.closest?.("label");
    if (wrappingLabel) return textOf(wrappingLabel);
    return textOf(node) || node.getAttribute?.("value") || node.getAttribute?.("title") || "";
  };
  const ratingValueOf = (node) => {
    if (!node || !(node instanceof Element)) return "";
    const item = node.closest?.(".ant-rate-star,.el-rate__item,[role='radio']");
    const root = item?.closest?.(".ant-rate,.el-rate,[role='radiogroup']");
    if (!item || !root || !isVisible(item)) return "";
    const rootText = String(root.getAttribute("aria-label") || root.innerText || root.textContent || root.className || "");
    if (!root.matches?.(".ant-rate,.el-rate") && !/评分|星级|rating|rate/i.test(rootText)) return "";
    const items = Array.from(root.querySelectorAll(".ant-rate-star,.el-rate__item,[role='radio']"))
      .filter(isVisible);
    const index = items.indexOf(item);
    return index >= 0 ? String(index + 1) : "";
  };
  const isChoice = (node) => {
    if (!node || !(node instanceof Element) || !isVisible(node) || isDisabled(node)) return false;
    if (node instanceof HTMLInputElement) {
      return ["radio", "checkbox"].includes((node.type || "").toLowerCase());
    }
    const role = node.getAttribute("role") || "";
    if (["radio", "checkbox", "option", "menuitemradio", "menuitemcheckbox"].includes(role)) return true;
    if (node.hasAttribute("aria-checked") || node.hasAttribute("aria-selected") || node.hasAttribute("aria-pressed")) return true;
    if (node instanceof HTMLButtonElement || node.tagName === "BUTTON" || node.closest("button") === node) {
      return Boolean(labelOf(node));
    }
    const cls = String(node.className || "").toLowerCase();
    return /card|option|choice|selectable|rate-star|rate__item/.test(cls) && Boolean(labelOf(node));
  };
  const assignRef = (node) => {
    let ref = window.__piElementReverseMap?.get(node);
    if (ref) return ref;
    if (!window.__piElementMap) window.__piElementMap = {};
    if (!window.__piElementReverseMap) window.__piElementReverseMap = new WeakMap();
    if (!window.__piRefCounter) window.__piRefCounter = 0;
    ref = "ref_" + ++window.__piRefCounter;
    window.__piElementMap[ref] = new WeakRef(node);
    window.__piElementReverseMap.set(node, ref);
    return ref;
  };
  const selector = [
    'input[type="radio"]',
    'input[type="checkbox"]',
    '[role="radio"]',
    '[role="checkbox"]',
    '[role="option"]',
    '[role="menuitemradio"]',
    '[role="menuitemcheckbox"]',
    '[aria-checked]',
    '[aria-selected]',
    '[aria-pressed]',
    'button',
    'label',
    '.ant-rate-star',
    '.el-rate__item',
    '.option',
    '.choice',
    '.selectable',
    '[class*="card"]',
  ].join(",");
  const wanted = normalize(optionText);
  const seen = new Set();
  const candidates = [];
  for (const node of Array.from(document.body?.querySelectorAll(selector) || [])) {
    const choiceNode = isChoice(node)
      ? node
      : (node instanceof HTMLLabelElement
        ? (node.control || node.querySelector('input[type="radio"], input[type="checkbox"]') || node)
        : node);
    if (isDisabled(node) || !isChoice(choiceNode) || seen.has(choiceNode)) continue;
    seen.add(choiceNode);
    const label = labelOf(choiceNode);
    if (!label) continue;
    candidates.push({
      node: choiceNode,
      text: label,
      role: choiceNode.getAttribute("role") || choiceNode.tagName.toLowerCase(),
    });
  }
  const exact = candidates.filter((item) => normalize(item.text) === wanted);
  const matches = exact.length > 0
    ? exact
    : candidates.filter((item) => normalize(item.text).includes(wanted));
  return {
    matches: matches.map((item) => ({
      refId: assignRef(item.node),
      text: item.text,
      role: item.role,
    })),
    available_options: candidates.map((item, index) => ({
      index,
      text: item.text,
      role: item.role,
    })).slice(0, 20),
  };
}
