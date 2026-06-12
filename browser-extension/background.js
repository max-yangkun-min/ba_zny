// Blade 浏览器助手 service worker。
//
// 通信层：原生 WebSocket 直连 BA server（/api/browser/ws），首条 auth 消息鉴权，
// 心跳保活（Chrome 116+ WebSocket 消息会刷新 SW idle timer），断线指数退避重连，
// chrome.alarms 仅作为断线后唤醒重连的兜底。
// 执行层：沿用 pi-browser-agent 验证过的 CDP 实现（runCommand 及以下）。
//
// 绑定模型：bindings = { tabId -> sessionId }，本地 chrome.storage.session 为
// 事实来源（浏览器重启即清空）；重连后通过 register 消息向 server 恢复。

const HEARTBEAT_INTERVAL_MS = 20000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 60000;

let ws = null;
let wsState = "disconnected"; // disconnected | connecting | connected | auth_failed
let authedUser = null;
let reconnectDelay = RECONNECT_MIN_MS;
let heartbeatTimer = null;
let reconnectTimer = null;

let bindings = {}; // tabId(number) -> sessionId(string)
let tabGroupId = null;
let debuggerAttached = new Set();

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ===== 配置与本地状态 =====

async function getConfig() {
  const data = await chrome.storage.local.get(["serverUrl", "apiKey", "clientId"]);
  if (!data.clientId) {
    data.clientId = "ext_" + crypto.randomUUID();
    await chrome.storage.local.set({ clientId: data.clientId });
  }
  return data;
}

async function loadBindings() {
  const data = await chrome.storage.session.get("bindings");
  bindings = data.bindings || {};
}

async function saveBindings() {
  await chrome.storage.session.set({ bindings });
}

// ===== WebSocket 连接 =====

function wsEndpoint(serverUrl) {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/$/, "") + "/api/browser/ws";
  url.search = "";
  return url.toString();
}

function send(message) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

async function connect() {
  const config = await getConfig();
  if (!config.serverUrl || !config.apiKey) {
    wsState = "disconnected";
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  await loadBindings();
  wsState = "connecting";
  let socket;
  try {
    socket = new WebSocket(wsEndpoint(config.serverUrl));
  } catch (e) {
    console.warn("[Blade] WebSocket create failed:", e);
    wsState = "disconnected";
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    socket.send(JSON.stringify({ type: "auth", token: config.apiKey, client_id: config.clientId }));
  };

  socket.onmessage = async (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "auth_ok") {
      wsState = "connected";
      authedUser = message.user;
      reconnectDelay = RECONNECT_MIN_MS;
      const entries = await Promise.all(
        Object.entries(bindings).map(async ([tabId, sessionId]) => {
          const entry = { tab_id: Number(tabId), session_id: sessionId };
          try {
            const tab = await chrome.tabs.get(Number(tabId));
            entry.url = tab.url;
            entry.title = tab.title;
          } catch {}
          return entry;
        })
      );
      socket.send(JSON.stringify({ type: "register", bindings: entries }));
      startHeartbeat();
      console.log("[Blade] connected as", authedUser);
    } else if (message.type === "execute") {
      await handleExecute(message);
    } else if (message.type === "bound") {
      await setLocalBinding(message.tab_id, message.session_id);
    } else if (message.type === "unbound") {
      await removeLocalBinding(message.tab_id);
    } else if (message.type === "ping") {
      send({ type: "pong" });
    }
  };

  socket.onclose = (event) => {
    if (ws === socket) {
      ws = null;
      authedUser = null;
      stopHeartbeat();
      if (event.code === 1008) {
        // 鉴权失败（key 无效/已撤销）：不要静默重试，等用户重新配置
        wsState = "auth_failed";
      } else {
        wsState = "disconnected";
        scheduleReconnect();
      }
    }
  };
  socket.onerror = () => socket.close();
}

function disconnect() {
  stopHeartbeat();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) {
    const socket = ws;
    ws = null;
    try { socket.close(); } catch {}
  }
  wsState = "disconnected";
  authedUser = null;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => send({ type: "ping" }), HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

// 断线兜底：alarm 唤醒被回收的 SW 后尝试重连（最小周期 0.5 分钟）
chrome.alarms.create("blade-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "blade-reconnect" && wsState === "disconnected") connect();
});

// ===== 指令执行（协议 → 既有执行层的适配） =====

const ACTION_TO_TOOL = { open: "new_tab", read: "read_page" };

async function handleExecute(message) {
  const { id, action, tab_id: tabId, args = {} } = message;
  let result;
  try {
    if (action !== "open" && tabId !== undefined && bindings[tabId] === undefined) {
      result = { error: "页面未绑定或已被用户停止" };
    } else {
      if (tabId !== undefined) await showIndicators(tabId);
      const tool = ACTION_TO_TOOL[action] || action;
      const toolArgs = { ...args, tabId };
      if (toolArgs.ref !== undefined) {
        toolArgs.ref_id = toolArgs.ref;
        delete toolArgs.ref;
      }
      result = await runCommand({ tool, args: toolArgs });
    }
  } catch (e) {
    result = { error: e?.message || String(e) };
  }
  const ok = !result?.error;
  const data = ok ? normalizeResult(action, result) : {};
  send({ type: "result", id, ok, data, error: ok ? undefined : result.error });
}

function normalizeResult(action, result) {
  if (action === "open") return { tab_id: result.tabId, url: result.url, title: result.title };
  return result;
}

// ===== 绑定管理 =====

async function setLocalBinding(tabId, sessionId) {
  // 一个会话同时只控制一个 tab：清掉同会话的旧绑定
  for (const [existing, sid] of Object.entries(bindings)) {
    if (sid === sessionId && Number(existing) !== tabId) {
      await removeLocalBinding(Number(existing));
    }
  }
  bindings[tabId] = sessionId;
  await saveBindings();
  await showStaticIndicator(tabId);
}

async function removeLocalBinding(tabId) {
  if (bindings[tabId] === undefined) return;
  delete bindings[tabId];
  await saveBindings();
  await hideIndicators(tabId);
  try { await chrome.tabs.sendMessage(tabId, { type: "HIDE_STATIC_INDICATOR" }); } catch {}
  await detachDebugger(tabId);
}

async function userUnbind(tabId) {
  send({ type: "unbind", tab_id: tabId, reason: "stopped_by_user" });
  await removeLocalBinding(tabId);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  debuggerAttached.delete(tabId);
  if (bindings[tabId] !== undefined) {
    send({ type: "tab_closed", tab_id: tabId });
    delete bindings[tabId];
    await saveBindings();
  }
});

// ===== 来自内容脚本与 popup 的消息 =====

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "STOP_AGENT") {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) await userUnbind(tabId);
      sendResponse({ success: true });
    } else if (msg.type === "STATIC_INDICATOR_HEARTBEAT") {
      sendResponse({ success: sender.tab?.id !== undefined && bindings[sender.tab.id] !== undefined });
    } else if (msg.type === "popup:getState") {
      const config = await getConfig();
      await loadBindings();
      sendResponse({
        wsState,
        user: authedUser,
        serverUrl: config.serverUrl || "",
        hasApiKey: Boolean(config.apiKey),
        bindings,
      });
    } else if (msg.type === "popup:setConfig") {
      await chrome.storage.local.set({ serverUrl: msg.serverUrl, apiKey: msg.apiKey });
      disconnect();
      reconnectDelay = RECONNECT_MIN_MS;
      await connect();
      sendResponse({ success: true });
    } else if (msg.type === "popup:bindTab") {
      const bindMsg = { type: "bind", tab_id: msg.tabId, session_id: msg.sessionId };
      try {
        const tab = await chrome.tabs.get(msg.tabId);
        bindMsg.url = tab.url;
        bindMsg.title = tab.title;
      } catch {}
      send(bindMsg);
      await setLocalBinding(msg.tabId, msg.sessionId);
      sendResponse({ success: true });
    } else if (msg.type === "popup:unbindTab") {
      await userUnbind(msg.tabId);
      sendResponse({ success: true });
    }
  })();
  return true; // 异步 sendResponse
});

// ===== 以下为沿用 pi-browser-agent 的执行层（CDP + 注入脚本） =====

async function ensureTabGroup(tabId) {
  try {
    if (tabGroupId !== null) {
      try {
        await chrome.tabGroups.get(tabGroupId);
      } catch {
        tabGroupId = null;
      }
    }
    const groupId = await chrome.tabs.group({ tabIds: tabId, groupId: tabGroupId ?? undefined });
    if (tabGroupId === null) {
      tabGroupId = groupId;
      await chrome.tabGroups.update(groupId, { title: "🤖 Blade", color: "purple", collapsed: false });
    }
  } catch (e) {
    console.warn("Tab group error:", e);
  }
}

async function showIndicators(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SHOW_AGENT_INDICATORS" }); } catch {}
}
async function hideIndicators(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "HIDE_AGENT_INDICATORS" }); } catch {}
}
async function showStaticIndicator(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SHOW_STATIC_INDICATOR" }); } catch {}
}
async function updateCursor(tabId, x, y) {
  try { await chrome.tabs.sendMessage(tabId, { type: "UPDATE_PHANTOM_CURSOR", x, y }); } catch {}
}
async function hideForToolUse(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "HIDE_FOR_TOOL_USE" }); } catch {}
}
async function showAfterToolUse(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SHOW_AFTER_TOOL_USE" }); } catch {}
}

async function attachDebugger(tabId) {
  if (debuggerAttached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  debuggerAttached.add(tabId);
}

async function detachDebugger(tabId) {
  if (!debuggerAttached.has(tabId)) return;
  try { await chrome.debugger.detach({ tabId }); } catch {}
  debuggerAttached.delete(tabId);
}

async function cdp(tabId, method, params = {}) {
  try {
    await attachDebugger(tabId);
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    // debugger 被 detach（比如页面导航），尝试重新 attach
    if (String(e).includes("Detached") || String(e).includes("not attached")) {
      debuggerAttached.delete(tabId);
      await attachDebugger(tabId);
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw e;
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) debuggerAttached.delete(source.tabId);
});

async function executeScreenshot(tabId, args = {}) {
  await hideForToolUse(tabId);
  try {
    await sleep(100);
    await attachDebugger(tabId);
    const result = await cdp(tabId, "Page.captureScreenshot", {
      format: args.format || "png",
      quality: args.quality || 80,
    });
    return { image: result.data, format: args.format || "png" };
  } finally {
    // 截图失败也要恢复视觉指示和停止按钮
    await showAfterToolUse(tabId);
  }
}

async function executeReadPage(tabId, args = {}) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (filter, depth, maxChars, refId) => {
      return window.__generateAccessibilityTree(filter, depth, maxChars, refId);
    },
    args: [args.filter || "all", args.depth || 15, args.maxChars || null, args.refId || null],
  });
  return results[0]?.result || { error: "No result" };
}

async function executeClick(tabId, args) {
  let x, y;
  if (args.ref_id) {
    const coords = await getElementCoords(tabId, args.ref_id);
    if (coords.error) return coords;
    x = coords.x; y = coords.y;
  } else if (args.x !== undefined && args.y !== undefined) {
    x = args.x; y = args.y;
  } else {
    return { error: "click requires ref_id or x,y" };
  }

  await updateCursor(tabId, x, y);
  await sleep(200);

  try {
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none", pointerType: "mouse"
    });
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse"
    });
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse"
    });
  } catch (e) {
    // 点击可能触发页面导航导致 debugger detach，这是正常的
    if (!String(e).includes("Detached") && !String(e).includes("not attached")) {
      throw e;
    }
  }

  // 等页面可能的导航完成
  await sleep(500);
  return { success: true, x, y };
}

async function executeType(tabId, args) {
  // 方案一：用注入脚本设置 value + dispatch 事件（兼容 React/Vue）
  if (args.ref_id) {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: (refId, text, clearFirst) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found" };

        el.focus();

        const nativeInputValueSetter =
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        const nativeTextareaValueSetter =
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;

        const setter = el instanceof HTMLTextAreaElement
          ? nativeTextareaValueSetter
          : nativeInputValueSetter;

        // 不带 clearFirst 时在原值后追加，与 CDP 输入路径的语义一致
        const newValue = clearFirst ? text : (el.value || "") + text;
        if (setter) {
          setter.call(el, newValue);
        } else {
          el.value = newValue;
        }

        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));

        const rect = el.getBoundingClientRect();
        return { success: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      },
      args: [args.ref_id, args.text, args.clearFirst || false],
    });

    const res = result?.[0]?.result;
    if (res?.error) return res;
    if (res?.x !== undefined) await updateCursor(tabId, res.x, res.y);
    return { success: true };
  }

  // 无 ref_id 时用 CDP 直接输入（对已聚焦元素有效）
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

async function executeKey(tabId, args) {
  const keyMap = {
    "Enter": { code: "Enter", keyCode: 13 },
    "Tab": { code: "Tab", keyCode: 9 },
    "Escape": { code: "Escape", keyCode: 27 },
    "Backspace": { code: "Backspace", keyCode: 8 },
    "ArrowDown": { code: "ArrowDown", keyCode: 40 },
    "ArrowUp": { code: "ArrowUp", keyCode: 38 },
    "ArrowLeft": { code: "ArrowLeft", keyCode: 37 },
    "ArrowRight": { code: "ArrowRight", keyCode: 39 },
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

async function executeNavigate(tabId, args) {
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

async function executeNewTab(args) {
  const tab = await chrome.tabs.create({ url: args.url || "about:blank", active: true });
  await ensureTabGroup(tab.id);
  await sleep(1500);
  await showStaticIndicator(tab.id);
  let url = args.url, title;
  try {
    const fresh = await chrome.tabs.get(tab.id);
    url = fresh.url || url;
    title = fresh.title;
  } catch {}
  return { success: true, tabId: tab.id, url, title };
}

async function executeScroll(tabId, args) {
  if (args.ref_id) {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (refId) => {
        const el = window.__piElementMap[refId]?.deref();
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      },
      args: [args.ref_id],
    });
  } else {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (dx, dy) => window.scrollBy({ left: dx || 0, top: dy || 0, behavior: "smooth" }),
      args: [args.x || 0, args.y || args.pixels || 300],
    });
  }
  return { success: true };
}

async function getElementCoords(tabId, refId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (refId) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found" };

      // 如果元素不在视口内，先滚动到可见位置
      let rect = el.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight ||
          rect.right < 0 || rect.left > window.innerWidth) {
        el.scrollIntoView({ behavior: "instant", block: "center" });
        rect = el.getBoundingClientRect();
      }

      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    },
    args: [refId],
  });
  return results[0]?.result || { error: "Script failed" };
}

async function runCommand(cmd) {
  const { tool, args = {} } = cmd;
  const tabId = args.tabId;

  if (!tabId && tool !== "new_tab") {
    return { error: "No tab bound" };
  }

  switch (tool) {
    case "screenshot": return executeScreenshot(tabId, args);
    case "read_page": return executeReadPage(tabId, args);
    case "click": return executeClick(tabId, args);
    case "type": return executeType(tabId, args);
    case "key": return executeKey(tabId, args);
    case "navigate": return executeNavigate(tabId, args);
    case "new_tab": return executeNewTab(args);
    case "scroll": return executeScroll(tabId, args);
    default: return { error: "Unknown tool: " + tool };
  }
}

// ===== 启动 =====

connect();
