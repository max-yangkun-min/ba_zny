// type 的光标驱动输入模型：目标判定 + 聚焦守卫（需求 4）。
// 病根回顾：旧 findTextTarget 用标签白名单在 ref 内取"第一个"可编辑节点再 selectNodeContents 设值，
// 飞书正文非标准选择器 → 退而选中靠前的标题 → 正文灌进标题。
//
// 新模型：输入落点 = 当前光标/聚焦处，而非解析出的 ref。这里的两个纯函数是决策的唯一真相源，
// executeType 注入页面的函数内联同一份逻辑（executeScript 序列化 + MV3 CSP 禁 eval，无法 import），
// 由 bg-text-target.test.mjs 直接对这两个纯函数锁死行为。改动务必两处同步。

export function behaviorEditable(node) {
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
}

function inSameRegion(target, active) {
  if (!target || !active) return false;
  return active === target || Boolean(target.contains?.(active)) || Boolean(active.contains?.(target));
}

export function classifyTypeTarget(target, active) {
  if (!target) return { code: "element_not_found" };
  const activeEditable = behaviorEditable(active);
  const inTarget = inSameRegion(target, active);

  if (activeEditable && inTarget) return { action: "insert_at_caret" };
  if (activeEditable && !inTarget) return { code: "focus_target_mismatch" };
  if (behaviorEditable(target)) return { action: "focus_then_insert" };
  return { action: "native_fallback" };
}
