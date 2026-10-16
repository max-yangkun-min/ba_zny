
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
