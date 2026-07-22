// type 的光标驱动输入模型：目标判定 + 聚焦守卫（需求 4）。
// 病根回顾：旧 findTextTarget 用标签白名单在 ref 内取"第一个"可编辑节点再 selectNodeContents 设值，
// 飞书正文非标准选择器 → 退而选中靠前的标题 → 正文灌进标题。
//
// 新模型：输入落点 = 当前光标/聚焦处，而非解析出的 ref。这里的两个纯函数是决策的唯一真相源，
// executeType 注入页面的函数内联同一份逻辑（executeScript 序列化 + MV3 CSP 禁 eval，无法 import），
// 由 bg-text-target.test.mjs 直接对这两个纯函数锁死行为。改动务必两处同步。

/**
 * 行为信号判定元素是否可编辑（对齐 accessibility-tree.js 的 isBehaviorEditable）。
 * isContentEditable 由浏览器沿祖先链计算，覆盖飞书/语雀/Notion 等自研 contenteditable 正文。
 */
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

/** target 与 active 是否属同一编辑区（互相包含或相等）。 */
function inSameRegion(target, active) {
  if (!target || !active) return false;
  return active === target || Boolean(target.contains?.(active)) || Boolean(active.contains?.(target));
}

/**
 * 决定 type --ref 的输入路径。纯函数，注入脚本内联同一逻辑。
 * 返回其中之一：
 *   { action: "insert_at_caret" }   光标已落在目标区（如刚 click 正文）→ 直接在光标处 CDP 输入
 *   { action: "focus_then_insert" } 目标本身可编辑但未聚焦 → 聚焦目标后在光标处 CDP 输入
 *   { action: "native_fallback" }   目标非直接可编辑（如 react 包装层）→ 兜底找内部标准输入框设值
 *   { code: "focus_target_mismatch" } 焦点是可编辑元素但落在目标区外（想输正文却聚焦标题）→ 守卫拦截
 *   { code: "element_not_found" }   目标不存在
 */
export function classifyTypeTarget(target, active) {
  if (!target) return { code: "element_not_found" };
  const activeEditable = behaviorEditable(active);
  const inTarget = inSameRegion(target, active);

  // 1) 光标已落在目标区 → 在光标处输入（click(正文)→type 的主路径）
  if (activeEditable && inTarget) return { action: "insert_at_caret" };
  // 2) 焦点是可编辑元素但不在目标区 → 焦点错位守卫（想输正文却聚焦在标题）
  if (activeEditable && !inTarget) return { code: "focus_target_mismatch" };
  // 3) 目标本身可编辑 → 聚焦目标后在光标处输入
  if (behaviorEditable(target)) return { action: "focus_then_insert" };
  // 4) 目标非直接可编辑 → 兜底走标准输入框设值（白名单降级为兜底）
  return { action: "native_fallback" };
}
