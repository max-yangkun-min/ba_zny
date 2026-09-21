import { assertControlAllowed } from "../control.js";
// 动作：页面导航 / 新开标签页。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 5（就绪判定）：以 tab.status + document.readyState 轮询就绪，替代固定 sleep。
import { waitFor, isControllableUrl } from "../util.js";
import { detachDebugger } from "../cdp.js";

/** 导航/新标签就绪判定的默认上界（ms）。 */
const NAV_READY_TIMEOUT_MS = 15000;

/**
 * 轮询到 tab 加载完成（status=complete 且 document.readyState=complete），替代盲 sleep（根因 A / D5）。
 * 受限页（chrome:// 等）无法注入脚本，status=complete 即视为就绪。
 * 返回 true=就绪、false=超时仍未就绪。
 */
async function waitForTabReady(tabId, timeout = NAV_READY_TIMEOUT_MS) {
  const ready = await waitFor(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status !== "complete") return false;
    if (!isControllableUrl(tab.url)) return true;
    const res = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => document.readyState })
      .catch(() => null);
    return res?.[0]?.result === "complete";
  }, { timeout, poll: 100 });
  return Boolean(ready);
}

export async function executeNavigate(tabId, args) {
  if (!args.url) return { error: "navigate requires url" };
  // 先 detach debugger，导航会断开它
  await detachDebugger(tabId);
  assertControlAllowed(tabId);
  await chrome.tabs.update(tabId, { url: args.url });
  const ready = await waitForTabReady(tabId);
  return { success: true, url: args.url, ready };
}

export async function executeNewTab(args) {
  assertControlAllowed(args.tabId);
  const source = args.tabId !== undefined ? await chrome.tabs.get(args.tabId) : null;
  assertControlAllowed(args.tabId);
  const tab = await chrome.tabs.create({
    url: args.url || "about:blank", active: true,
    ...(source ? { openerTabId: args.tabId, windowId: source.windowId } : {}),
  });
  const ready = await waitForTabReady(tab.id);
  let url = args.url;
  let title;
  try {
    const fresh = await chrome.tabs.get(tab.id);
    url = fresh.url || url;
    title = fresh.title;
  } catch {}
  return { success: true, tabId: tab.id, url, title, ready };
}
