// 控制层 / 光标指示器：向 content script（visual-indicator.js）发消息控制页面上的
// 停止按钮、幻影光标、操作意图气泡等视觉元素。均为 chrome.tabs.sendMessage 薄封装。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。

async function post(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {}
}

export async function showIndicators(tabId) {
  await post(tabId, { type: "SHOW_AGENT_INDICATORS" });
}
export async function hideIndicators(tabId) {
  await post(tabId, { type: "HIDE_AGENT_INDICATORS" });
}
export async function showStaticIndicator(tabId) {
  await post(tabId, { type: "SHOW_STATIC_INDICATOR" });
}
export async function updateCursor(tabId, x, y) {
  await post(tabId, { type: "UPDATE_PHANTOM_CURSOR", x, y });
}
export async function setCursorDragging(tabId, dragging) {
  await post(tabId, { type: "SET_CURSOR_DRAGGING", dragging });
}
export async function setAgentIntent(tabId, text, state = "normal") {
  if (!tabId || !text) return;
  await post(tabId, { type: "SET_AGENT_INTENT", text, state });
}
export async function clearAgentIntent(tabId) {
  if (!tabId) return;
  await post(tabId, { type: "CLEAR_AGENT_INTENT" });
}
export async function hideControlLayer(tabId) {
  await post(tabId, { type: "HIDE_CONTROL_LAYER" });
}
export async function showControlLayer(tabId) {
  await post(tabId, { type: "SHOW_CONTROL_LAYER" });
}
export async function hideForToolUse(tabId) {
  await post(tabId, { type: "HIDE_FOR_TOOL_USE" });
}
export async function showAfterToolUse(tabId) {
  await post(tabId, { type: "SHOW_AFTER_TOOL_USE" });
}
