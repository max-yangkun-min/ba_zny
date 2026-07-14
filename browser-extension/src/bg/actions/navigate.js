// 动作：页面导航 / 新开标签页。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 5（就绪判定：当前用固定 sleep + complete 监听，后续改 CDP 生命周期）的落点之一。
import { sleep } from "../util.js";
import { detachDebugger } from "../cdp.js";

export async function executeNavigate(tabId, args) {
  if (args.url) {
    // 先 detach debugger，导航会断开它
    await detachDebugger(tabId);
    await chrome.tabs.update(tabId, { url: args.url });
    await new Promise((resolve) => {
      const onUpdated = (id, changeInfo) => {
        if (id === tabId && changeInfo.status === "complete") {
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }, 10000);
    });
    await sleep(500);
    return { success: true, url: args.url };
  }
  return { error: "navigate requires url" };
}

export async function executeNewTab(args) {
  const tab = await chrome.tabs.create({ url: args.url || "about:blank", active: true });
  await sleep(300);
  let url = args.url, title;
  try {
    const fresh = await chrome.tabs.get(tab.id);
    url = fresh.url || url;
    title = fresh.title;
  } catch {}
  return { success: true, tabId: tab.id, url, title };
}
