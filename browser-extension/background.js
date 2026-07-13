// Blade 浏览器助手 service worker。
//
// 通信层：原生 WebSocket 直连 BA server（/api/browser/ws），首条 auth 消息鉴权，
// 心跳保活（Chrome 116+ WebSocket 消息会刷新 SW idle timer），断线指数退避重连，
// chrome.alarms 仅作为断线后唤醒重连的兜底。
// 执行层：沿用 pi-browser-agent 验证过的 CDP 实现（runCommand 及以下）。
//
// 绑定模型：bindings = { tabId -> sessionId }，本地 chrome.storage.session 为
// 事实来源（浏览器重启即清空）；重连后通过 register 消息向 server 恢复。

import { DEFAULT_BA_URL, EXTENSION_AUTH_CLIENT_ID, FEATURE_FLAGS } from "./config.js";

const HEARTBEAT_INTERVAL_MS = 20000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 60000;
const PENDING_NAVIGATION_ACTION_TTL_MS = 10000;
const SIDE_PANEL_UNKNOWN_TAB_GRACE_MS = 250;
const BIND_ACK_TIMEOUT_MS = 10000;

let ws = null;
let wsState = "disconnected"; // disconnected | connecting | connected | auth_failed
let authedUser = null;
let reconnectDelay = RECONNECT_MIN_MS;
let heartbeatTimer = null;
let reconnectTimer = null;

let bindings = {}; // tabId(number) -> sessionId(string)
let groupAssistantContexts = {}; // groupId(number|string) -> { groupId, tabIds, activeTabId, url, title, openedAt, sessionId? }
let tabToAssistantGroup = {}; // tabId(number) -> groupId(number|string)
let debuggerAttached = new Set();
let pendingNavigationActions = new Map(); // sourceTabId(number) -> pending agent action
let pendingOpenedTabCandidates = new Map(); // openedTabId(number) -> sourceTabId(number)
let pendingBindAcks = new Map(); // `${tabId}:${sessionId}` -> { resolve, reject, timeoutId }

const sleep = ms => new Promise(r => setTimeout(r, ms));

function notifySidePanelStateChanged() {
  chrome.runtime.sendMessage({ type: "sidepanel:stateChanged" }).catch(() => null);
}

// ===== 侧边栏入口 =====

if (FEATURE_FLAGS.sidePanel && chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((error) => {
    console.warn("[Blade] side panel behavior setup failed:", error);
  });
}

if (FEATURE_FLAGS.sidePanel && chrome.action?.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab?.id) return;
    const contextPromise = ensureGroupAssistantContext(tab).catch((error) => {
      console.warn("[Blade] group assistant context setup failed:", error);
    });
    const openPromise = chrome.sidePanel?.open
      ? chrome.sidePanel.open({ windowId: tab.windowId }).catch((error) => {
          console.warn("[Blade] side panel open failed:", error);
        })
      : Promise.resolve();
    const optionsPromise = chrome.sidePanel?.setOptions
      ? chrome.sidePanel.setOptions({
          tabId: tab.id,
          path: "dist/sidepanel.react.html",
          enabled: true,
        }).catch((error) => {
          console.warn("[Blade] side panel options setup failed:", error);
        })
      : Promise.resolve();
    await Promise.all([contextPromise, openPromise, optionsPromise]);
  });
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  await syncSidePanelForActiveTab(tabId, windowId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete" || changeInfo.url) {
    syncSidePanelForActiveTab(tabId).catch(() => null);
    maybeAttachPendingOpenedTab(tabId, changeInfo.url).catch(() => null);
  }
});

if (chrome.webNavigation?.onCreatedNavigationTarget) {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    maybeAttachAgentOpenedTab(details.sourceTabId, details.tabId, "webNavigation.onCreatedNavigationTarget", {
      url: details.url,
    }).catch((error) => {
      console.warn("[Blade] agent-opened tab attach failed:", error);
    });
  });
}

chrome.tabs.onCreated.addListener((tab) => {
  if (tab?.openerTabId === undefined || tab?.id === undefined) return;
  maybeAttachAgentOpenedTab(tab.openerTabId, tab.id, "tabs.onCreated openerTabId", tab).catch((error) => {
    console.warn("[Blade] opener tab attach failed:", error);
  });
});

// ===== 配置与本地状态 =====

async function getConfig() {
  const data = await chrome.storage.local.get(["serverUrl", "apiKey", "clientId", "auth"]);
  if (!data.clientId) {
    data.clientId = "ext_" + crypto.randomUUID();
    await chrome.storage.local.set({ clientId: data.clientId });
  }
  data.serverUrl = data.serverUrl || DEFAULT_BA_URL;
  if (!data.apiKey && data.auth?.accessToken) {
    data.apiKey = data.auth.accessToken;
  }
  return data;
}

function apiUrl(serverUrl, path) {
  const url = new URL(serverUrl);
  url.pathname = url.pathname.replace(/\/$/, "") + path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function authExpiresAt(expiresInSeconds) {
  return Date.now() + Number(expiresInSeconds || 0) * 1000;
}

function normalizeAuthPayload(payload) {
  const user = payload.user || {
    id: payload.user_id,
    username: payload.username,
    display_name: payload.display_name,
    avatar_url: payload.avatar_url,
  };
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: authExpiresAt(payload.expires_in),
    tokenType: payload.token_type || "Bearer",
    user,
  };
}

async function saveAuth(payload) {
  const auth = normalizeAuthPayload(payload);
  if (!auth.accessToken || !auth.refreshToken) {
    throw new Error("Blade Agent 授权结果缺少 token");
  }
  await chrome.storage.local.set({ auth, apiKey: auth.accessToken });
  return auth;
}

function launchWebAuthFlow(details) {
  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow(details, (redirectUrl) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!redirectUrl) {
        reject(new Error("Blade Agent 授权未完成"));
        return;
      }
      resolve(redirectUrl);
    });
  });
}

async function loginWithBA() {
  const config = await getConfig();
  const redirectUri = chrome.identity.getRedirectURL("ba");
  const state = crypto.randomUUID();
  const url = new URL(apiUrl(config.serverUrl, "/api/auth/extension/authorize"));
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("client_id", EXTENSION_AUTH_CLIENT_ID);
  url.searchParams.set("state", state);
  const redirectUrl = await launchWebAuthFlow({ url: url.toString(), interactive: true });
  const returned = new URL(redirectUrl);
  const params = new URLSearchParams(returned.hash.replace(/^#/, "") || returned.search.replace(/^\?/, ""));
  if (params.get("state") !== state) {
    throw new Error("Blade Agent 授权状态校验失败");
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("Blade Agent 授权结果缺少 code");
  }
  const response = await fetch(apiUrl(config.serverUrl, "/api/auth/extension/token"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, client_id: EXTENSION_AUTH_CLIENT_ID }),
  });
  if (!response.ok) {
    throw new Error("Blade Agent 授权换取 token 失败");
  }
  const auth = await saveAuth(await response.json());
  disconnect();
  reconnectDelay = RECONNECT_MIN_MS;
  await connect();
  notifySidePanelStateChanged();
  return auth;
}

async function refreshAuth(force = false) {
  const { serverUrl, auth } = await getConfig();
  if (!auth?.refreshToken) return null;
  const shouldRefresh = force || !auth.expiresAt || auth.expiresAt - Date.now() < 5 * 60 * 1000;
  if (!shouldRefresh) return auth;
  const response = await fetch(apiUrl(serverUrl, "/api/auth/extension/refresh"), {
    method: "POST",
    headers: { Authorization: `Bearer ${auth.refreshToken}` },
  });
  if (!response.ok) {
    await chrome.storage.local.remove(["apiKey", "auth"]);
    disconnect();
    throw new Error("BA 登录已失效，请重新登录");
  }
  const nextAuth = await saveAuth(await response.json());
  disconnect();
  reconnectDelay = RECONNECT_MIN_MS;
  await connect();
  notifySidePanelStateChanged();
  return nextAuth;
}

async function logoutFromBA() {
  const { serverUrl, auth } = await getConfig();
  if (auth?.accessToken) {
    fetch(apiUrl(serverUrl, "/api/auth/extension/revoke"), {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    }).catch(() => null);
  }
  await chrome.storage.local.remove(["apiKey", "auth"]);
  await loadGroupAssistantContexts();
  await loadBindings();
  for (const tabId of Object.keys(bindings)) {
    try { await hideIndicators(Number(tabId)); } catch {}
  }
  bindings = {};
  await saveBindings();
  await saveGroupAssistantContexts();
  disconnect();
  notifySidePanelStateChanged();
}

async function loadBindings() {
  const data = await chrome.storage.session.get("bindings");
  bindings = data.bindings || {};
}

async function saveBindings() {
  await chrome.storage.session.set({ bindings });
}

async function loadGroupAssistantContexts() {
  const data = await chrome.storage.session.get(["groupAssistantContexts", "tabToAssistantGroup", "tabAssistantContexts"]);
  groupAssistantContexts = data.groupAssistantContexts || {};
  tabToAssistantGroup = data.tabToAssistantGroup || {};
  if (Object.keys(groupAssistantContexts).length === 0 && data.tabAssistantContexts) {
    for (const context of Object.values(data.tabAssistantContexts)) {
      if (!context?.tabId) continue;
      const groupId = `legacy-${context.tabId}`;
      tabToAssistantGroup[context.tabId] = groupId;
      groupAssistantContexts[groupId] = {
        groupId,
        tabIds: [context.tabId],
        activeTabId: context.tabId,
        url: context.url || "",
        title: context.title || "",
        domain: context.domain || "",
        openedAt: context.openedAt || new Date().toISOString(),
        sessionId: context.sessionId,
      };
    }
    await saveGroupAssistantContexts();
  }
}

async function saveGroupAssistantContexts() {
  await chrome.storage.session.set({ groupAssistantContexts, tabToAssistantGroup });
}

async function buildRegisterBindings() {
  await loadBindings();
  await loadGroupAssistantContexts();
  const entries = [];
  const registeredGroups = new Set();
  const registeredTabs = new Set();

  for (const [tabIdText, sessionId] of Object.entries(bindings)) {
    const tabId = Number(tabIdText);
    const groupId = tabToAssistantGroup[tabId];
    const context = groupId !== undefined ? groupAssistantContexts[groupId] : null;
    const groupKey = groupId !== undefined ? `group:${groupId}` : `tab:${tabId}`;
    if (registeredGroups.has(groupKey)) continue;

    let registerTabId = tabId;
    const activeTabId = Number(context?.activeTabId);
    if (Number.isFinite(activeTabId) && bindings[activeTabId] === sessionId) {
      registerTabId = activeTabId;
    }
    if (registeredTabs.has(registerTabId)) {
      registeredGroups.add(groupKey);
      continue;
    }

    const entry = {
      tab_id: registerTabId,
      session_id: sessionId,
      group_id: groupId,
      tab_ids: context?.tabIds,
      active_tab_id: registerTabId,
    };
    try {
      const tab = await chrome.tabs.get(registerTabId);
      entry.url = tab.url;
      entry.title = tab.title;
    } catch {}
    entries.push(entry);
    registeredTabs.add(registerTabId);
    registeredGroups.add(groupKey);
  }

  return entries;
}

function contextForGroupTab(tab, existing = {}) {
  let domain = existing.domain || "";
  if (tab?.url) {
    try {
      domain = new URL(tab.url).hostname;
    } catch {
      domain = tab.url;
    }
  }
  return {
    ...existing,
    activeTabId: tab.id,
    url: tab.url || existing.url || "",
    title: tab.title || existing.title || "",
    domain,
    openedAt: existing.openedAt || new Date().toISOString(),
  };
}

async function ensureGroupAssistantContext(tab) {
  if (!tab?.id) throw new Error("无法识别当前页面");
  await loadGroupAssistantContexts();
  let groupId = tabToAssistantGroup[tab.id];
  let existing = groupId !== undefined ? groupAssistantContexts[groupId] : null;
  if (!existing) {
    groupId = await ensureTabGroup(tab.id);
    existing = {
      groupId,
      tabIds: [],
      openedAt: new Date().toISOString(),
    };
  }
  const tabIds = Array.from(new Set([...(existing.tabIds || []), tab.id]));
  const context = {
    ...contextForGroupTab(tab, existing),
    groupId,
    tabIds,
  };
  groupAssistantContexts[groupId] = context;
  for (const id of tabIds) tabToAssistantGroup[id] = groupId;
  await saveGroupAssistantContexts();
  await showStaticIndicator(tab.id);
  await syncSidePanelForActiveTab(tab.id);
  notifySidePanelStateChanged();
  return context;
}

async function getCurrentGroupAssistantContext() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) return null;
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tab.id];
  const context = groupId !== undefined ? groupAssistantContexts[groupId] : null;
  if (!context) return null;
  const next = {
    ...contextForGroupTab(tab, context),
    groupId,
    tabIds: Array.from(new Set([...(context.tabIds || []), tab.id])),
  };
  groupAssistantContexts[groupId] = next;
  tabToAssistantGroup[tab.id] = groupId;
  await saveGroupAssistantContexts();
  return next;
}

async function getGroupAssistantContextForTab(tabId) {
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tabId];
  return groupId !== undefined ? groupAssistantContexts[groupId] || null : null;
}

async function getSidePanelKeepOpenContext(tabId) {
  const context = await getGroupAssistantContextForTab(tabId);
  if (context) return context;
  return await getPendingAgentOpenedTabContext(tabId);
}

async function syncSidePanelForActiveTab(tabId, windowId = undefined) {
  if (!FEATURE_FLAGS.sidePanel || !chrome.sidePanel?.setOptions || !tabId) return;
  let keepOpenContext = await getSidePanelKeepOpenContext(tabId);
  if (keepOpenContext) {
    await chrome.sidePanel.setOptions({
      tabId,
      path: "dist/sidepanel.react.html",
      enabled: true,
    }).catch((error) => {
      console.warn("[Blade] side panel active-tab sync failed:", error);
    });
    notifySidePanelStateChanged();
    return;
  }
  await sleep(SIDE_PANEL_UNKNOWN_TAB_GRACE_MS);
  keepOpenContext = await getSidePanelKeepOpenContext(tabId);
  if (keepOpenContext) {
    await chrome.sidePanel.setOptions({
      tabId,
      path: "dist/sidepanel.react.html",
      enabled: true,
    }).catch((error) => {
      console.warn("[Blade] side panel active-tab sync failed:", error);
    });
    notifySidePanelStateChanged();
    return;
  }
  await chrome.sidePanel.setOptions({
    tabId,
    path: "dist/sidepanel.react.html",
    enabled: false,
  }).catch((error) => {
    console.warn("[Blade] side panel active-tab sync failed:", error);
  });
  notifySidePanelStateChanged();
  await closeSidePanelForWindow(tabId, windowId);
}

async function closeSidePanelForWindow(tabId, windowId = undefined) {
  if (!chrome.sidePanel?.close) return;
  try {
    let targetWindowId = windowId;
    if (targetWindowId === undefined) {
      const tab = await chrome.tabs.get(tabId);
      targetWindowId = tab?.windowId;
    }
    if (targetWindowId !== undefined) {
      await chrome.sidePanel.close({ windowId: targetWindowId });
    }
  } catch (error) {
    console.warn("[Blade] side panel close failed:", error);
  }
}

async function openSidePanelForGroupTab(tabId) {
  if (!FEATURE_FLAGS.sidePanel || !chrome.sidePanel?.setOptions || !tabId) return;
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {}
  await chrome.sidePanel.setOptions({
    tabId,
    path: "dist/sidepanel.react.html",
    enabled: true,
  }).catch((error) => {
    console.warn("[Blade] side panel group-tab options failed:", error);
  });
  if (tab?.windowId !== undefined && chrome.sidePanel?.open) {
    await chrome.sidePanel.open({ windowId: tab.windowId }).catch((error) => {
      console.warn("[Blade] side panel group-tab open failed:", error);
    });
  }
}

async function updateGroupAssistantSession(groupId, sessionId) {
  if (groupId === undefined || groupId === null || !sessionId) throw new Error("无法记录当前页面组会话");
  await loadGroupAssistantContexts();
  const context = groupAssistantContexts[groupId];
  if (!context) throw new Error("当前页面组未打开助手");
  const tabIds = context.tabIds || [];
  groupAssistantContexts[groupId] = { ...context, sessionId };
  for (const tabId of tabIds) {
    bindings[tabId] = sessionId;
    tabToAssistantGroup[tabId] = groupId;
  }
  await saveBindings();
  await saveGroupAssistantContexts();
  for (const tabId of tabIds) {
    await showStaticIndicator(tabId);
  }
  notifySidePanelStateChanged();
  return groupAssistantContexts[groupId];
}

async function findGroupAssistantContextBySession(sessionId) {
  await loadGroupAssistantContexts();
  const entry = Object.values(groupAssistantContexts).find((context) => context?.sessionId === sessionId);
  return entry || null;
}

async function restoreSessionTab(sessionId) {
  const context = await findGroupAssistantContextBySession(sessionId);
  const tabId = context?.activeTabId || context?.tabIds?.[0];
  if (!tabId) return { restored: false };
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== undefined && chrome.windows?.update) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await chrome.tabs.update(tabId, { active: true });
    return { restored: true, tabId, groupId: context.groupId, title: tab.title, url: tab.url };
  } catch {
    await removeTabFromAssistantGroup(tabId);
    return { restored: false };
  }
}

async function removeTabFromAssistantGroup(tabId) {
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tabId];
  if (groupId === undefined) return;
  const context = groupAssistantContexts[groupId];
  delete tabToAssistantGroup[tabId];
  if (context) {
    const tabIds = (context.tabIds || []).filter((id) => Number(id) !== Number(tabId));
    if (tabIds.length === 0) {
      delete groupAssistantContexts[groupId];
    } else {
      groupAssistantContexts[groupId] = {
        ...context,
        tabIds,
        activeTabId: Number(context.activeTabId) === Number(tabId) ? tabIds[0] : context.activeTabId,
      };
    }
  }
  await saveGroupAssistantContexts();
  notifySidePanelStateChanged();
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

function bindAckKey(tabId, sessionId) {
  return `${Number(tabId)}:${sessionId}`;
}

function waitForServerBinding(tabId, sessionId) {
  const key = bindAckKey(tabId, sessionId);
  const existing = pendingBindAcks.get(key);
  if (existing) return existing.promise;
  let resolveAck;
  let rejectAck;
  const promise = new Promise((resolve, reject) => {
    resolveAck = resolve;
    rejectAck = reject;
  });
  const timeoutId = setTimeout(() => {
    pendingBindAcks.delete(key);
    rejectAck(new Error("当前网页连接超时，请稍后重试"));
  }, BIND_ACK_TIMEOUT_MS);
  pendingBindAcks.set(key, { resolve: resolveAck, reject: rejectAck, timeoutId, promise });
  return promise;
}

function resolveServerBinding(tabId, sessionId) {
  const pending = pendingBindAcks.get(bindAckKey(tabId, sessionId));
  if (!pending) return;
  clearTimeout(pending.timeoutId);
  pendingBindAcks.delete(bindAckKey(tabId, sessionId));
  pending.resolve();
}

function rejectPendingBindAcks(error) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    clearTimeout(pending.timeoutId);
    pending.reject(error);
    pendingBindAcks.delete(key);
  }
}

function rejectPendingBindAcksForTab(tabId) {
  for (const [key, pending] of pendingBindAcks.entries()) {
    if (!key.startsWith(`${Number(tabId)}:`)) continue;
    clearTimeout(pending.timeoutId);
    pending.reject(new Error("当前网页连接已取消"));
    pendingBindAcks.delete(key);
  }
}

async function connect() {
  const config = await getConfig();
  if (!config.serverUrl || !config.apiKey) {
    wsState = "disconnected";
    notifySidePanelStateChanged();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  await loadBindings();
  wsState = "connecting";
  notifySidePanelStateChanged();
  let socket;
  try {
    socket = new WebSocket(wsEndpoint(config.serverUrl));
  } catch (e) {
    console.warn("[Blade] WebSocket create failed:", e);
    wsState = "disconnected";
    notifySidePanelStateChanged();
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
      notifySidePanelStateChanged();
      const entries = await buildRegisterBindings();
      socket.send(JSON.stringify({ type: "register", bindings: entries }));
      startHeartbeat();
      console.log("[Blade] connected as", authedUser);
    } else if (message.type === "execute") {
      await handleExecute(message);
    } else if (message.type === "bound") {
      await setLocalBinding(message.tab_id, message.session_id);
      resolveServerBinding(message.tab_id, message.session_id);
    } else if (message.type === "unbound") {
      rejectPendingBindAcksForTab(message.tab_id);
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
        rejectPendingBindAcks(new Error("Blade Agent 登录已失效，请重新登录"));
      } else {
        wsState = "disconnected";
        rejectPendingBindAcks(new Error("浏览器助手连接已断开，请稍后重试"));
        scheduleReconnect();
      }
      notifySidePanelStateChanged();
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
  rejectPendingBindAcks(new Error("浏览器助手连接已断开"));
  notifySidePanelStateChanged();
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
  let pendingAction = null;
  try {
    if (action !== "open" && tabId !== undefined && bindings[tabId] === undefined) {
      result = { error: "页面未绑定或已被用户停止" };
    } else {
      if (tabId !== undefined) await showIndicators(tabId);
      if (tabId !== undefined && args.description) {
        await setAgentIntent(tabId, args.description);
      }
      const tool = ACTION_TO_TOOL[action] || action;
      const toolArgs = { ...args, tabId };
      if (toolArgs.ref !== undefined) {
        toolArgs.ref_id = toolArgs.ref;
        delete toolArgs.ref;
      }
      if (shouldRecordPendingNavigationAction(action, args) && tabId !== undefined) {
        pendingAction = await recordPendingNavigationAction(tabId, action, args);
      }
      result = await runCommand({ tool, args: toolArgs });
    }
  } catch (e) {
    result = { error: e?.message || String(e) };
  }
  const ok = !result?.error;
  if (!ok && tabId !== undefined && args.description) {
    await setAgentIntent(tabId, `${args.description}失败`, "error");
  }
  const data = ok ? normalizeResult(action, result) : {};
  if (ok && action === "open" && tabId !== undefined && data.tab_id !== undefined) {
    await attachOpenedTabToSessionGroup(tabId, data.tab_id, bindings[tabId]).catch((error) => {
      console.warn("[Blade] attach opened tab to assistant group failed:", error);
    });
  }
  if (!ok && pendingAction && tabId !== undefined) {
    pendingNavigationActions.delete(Number(tabId));
  } else if (ok && pendingAction) {
    schedulePendingNavigationCleanup(pendingAction);
  }
  send({
    type: "result",
    id,
    ok,
    data,
    error: ok ? undefined : result.error,
    code: ok ? undefined : (result.code || inferErrorCode(result.error)),
  });
}

function normalizeResult(action, result) {
  if (action === "open") return { tab_id: result.tabId, url: result.url, title: result.title };
  return result;
}

function inferErrorCode(error) {
  const text = String(error || "").toLowerCase();
  if (text.includes("element") && text.includes("not found")) return "element_not_found";
  if (text.includes("no tab bound")) return "no_bound_tab";
  if (text.includes("未绑定") || text.includes("已被用户停止")) return "stopped_by_user";
  return "";
}

// ===== 绑定管理 =====

async function setLocalBinding(tabId, sessionId) {
  bindings[tabId] = sessionId;
  await saveBindings();
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tabId];
  if (groupId !== undefined && groupAssistantContexts[groupId]) {
    await updateGroupAssistantSession(groupId, sessionId);
  }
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
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tabId];
  const context = groupId !== undefined ? groupAssistantContexts[groupId] : null;
  const tabIds = context?.tabIds?.length ? context.tabIds : [tabId];
  send({ type: "unbind", tab_id: tabId, group_id: groupId, reason: "stopped_by_user" });
  for (const id of tabIds) {
    await removeLocalBinding(id);
    delete tabToAssistantGroup[id];
  }
  if (groupId !== undefined) {
    delete groupAssistantContexts[groupId];
    await saveGroupAssistantContexts();
  }
}

async function bindSessionToTab(tabId, sessionId, tab = null) {
  if (!tab) {
    try { tab = await chrome.tabs.get(tabId); } catch {}
  }
  const context = await ensureGroupAssistantContext(tab || { id: tabId });
  await updateGroupAssistantSession(context.groupId, sessionId);
  const bindMsg = {
    type: "bind",
    tab_id: tabId,
    group_id: context.groupId,
    tab_ids: context.tabIds,
    active_tab_id: context.activeTabId || tabId,
    session_id: sessionId,
  };
  if (tab) {
    bindMsg.url = tab.url;
    bindMsg.title = tab.title;
  } else {
    try {
      const current = await chrome.tabs.get(tabId);
      bindMsg.url = current.url;
      bindMsg.title = current.title;
    } catch {}
  }
  if (wsState === "connected") {
    const ack = waitForServerBinding(tabId, sessionId);
    send(bindMsg);
    await ack;
  } else {
    const ack = waitForServerBinding(tabId, sessionId);
    reconnectDelay = RECONNECT_MIN_MS;
    await connect();
    await ack;
  }
  notifySidePanelStateChanged();
}

function shouldRecordPendingNavigationAction(action, args = {}) {
  if (action === "click" || action === "choose" || action === "select") return true;
  if (action === "key") {
    const key = String(args.key || args.text || args.value || "").toLowerCase();
    return key === "enter" || key === "return";
  }
  return false;
}

async function recordPendingNavigationAction(tabId, action, args = {}) {
  const sessionId = bindings[tabId];
  if (!sessionId) return null;
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[tabId];
  if (groupId === undefined || !groupAssistantContexts[groupId]) return null;
  clearExpiredPendingNavigationActions();
  const now = Date.now();
  const pending = {
    source_tab_id: Number(tabId),
    session_id: sessionId,
    group_id: groupId,
    action,
    started_at: now,
    expires_at: now + PENDING_NAVIGATION_ACTION_TTL_MS,
    description: args.description || "",
  };
  pendingNavigationActions.set(Number(tabId), pending);
  return pending;
}

function clearExpiredPendingNavigationActions(now = Date.now()) {
  for (const [sourceTabId, pending] of pendingNavigationActions.entries()) {
    if (!pending?.expires_at || pending.expires_at < now) {
      pendingNavigationActions.delete(sourceTabId);
    }
  }
}

function peekPendingNavigationAction(sourceTabId) {
  clearExpiredPendingNavigationActions();
  return pendingNavigationActions.get(Number(sourceTabId)) || null;
}

function consumePendingNavigationAction(sourceTabId) {
  const pending = peekPendingNavigationAction(sourceTabId);
  if (pending) pendingNavigationActions.delete(Number(sourceTabId));
  return pending;
}

function hasPendingOpenedTabCandidate(sourceTabId) {
  const numericSourceTabId = Number(sourceTabId);
  for (const candidateSourceTabId of pendingOpenedTabCandidates.values()) {
    if (Number(candidateSourceTabId) === numericSourceTabId) return true;
  }
  return false;
}

function schedulePendingNavigationCleanup(pending) {
  setTimeout(() => {
    const current = peekPendingNavigationAction(pending.source_tab_id);
    if (current !== pending) return;
    if (hasPendingOpenedTabCandidate(pending.source_tab_id)) return;
    pendingNavigationActions.delete(Number(pending.source_tab_id));
  }, SIDE_PANEL_UNKNOWN_TAB_GRACE_MS);
}

function isControllableUrl(url) {
  if (!url) return false;
  const lower = String(url).toLowerCase();
  return !(
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("file://") ||
    lower.startsWith("devtools://")
  );
}

function isWaitingForFinalUrl(url) {
  return !url || String(url).toLowerCase() === "about:blank";
}

async function getPendingAgentOpenedTabContext(tabId) {
  clearExpiredPendingNavigationActions();
  const candidateSourceTabId = pendingOpenedTabCandidates.get(Number(tabId));
  if (candidateSourceTabId !== undefined) {
    return peekPendingNavigationAction(candidateSourceTabId);
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.openerTabId !== undefined) {
      return peekPendingNavigationAction(tab.openerTabId);
    }
  } catch {}
  return null;
}

async function maybeAttachPendingOpenedTab(openedTabId, url = undefined) {
  const sourceTabId = pendingOpenedTabCandidates.get(Number(openedTabId));
  if (sourceTabId === undefined) return;
  let currentUrl = url;
  if (!currentUrl) {
    try {
      const tab = await chrome.tabs.get(openedTabId);
      currentUrl = tab?.url || "";
    } catch {}
  }
  if (currentUrl && isControllableUrl(currentUrl)) {
    pendingOpenedTabCandidates.delete(Number(openedTabId));
    await maybeAttachAgentOpenedTab(sourceTabId, openedTabId, "tabs.onUpdated candidate", { url: currentUrl });
  }
}

async function attachOpenedTabToSessionGroup(sourceTabId, openedTabId, sessionId) {
  if (!openedTabId || !sessionId) return null;
  await loadGroupAssistantContexts();
  const groupId = tabToAssistantGroup[sourceTabId];
  const context = groupId !== undefined ? groupAssistantContexts[groupId] : null;
  if (!context) return null;
  try {
    const numericGroupId = Number(groupId);
    if (Number.isFinite(numericGroupId)) {
      await chrome.tabs.group({ tabIds: openedTabId, groupId: numericGroupId });
    }
  } catch (error) {
    console.warn("[Blade] tab group join failed:", error);
  }
  let openedTab = null;
  try {
    openedTab = await chrome.tabs.get(openedTabId);
  } catch {}
  const tabIds = Array.from(new Set([...(context.tabIds || []), openedTabId]));
  groupAssistantContexts[groupId] = {
    ...contextForGroupTab(openedTab || { id: openedTabId }, context),
    groupId,
    tabIds,
    activeTabId: openedTabId,
    sessionId,
  };
  for (const id of tabIds) {
    tabToAssistantGroup[id] = groupId;
    bindings[id] = sessionId;
  }
  await saveBindings();
  await saveGroupAssistantContexts();
  await showStaticIndicator(openedTabId);
  await openSidePanelForGroupTab(openedTabId);
  if (wsState === "connected") {
    send({
      type: "group_tabs_changed",
      session_id: sessionId,
      group_id: groupId,
      tab_ids: tabIds,
      active_tab_id: openedTabId,
      url: openedTab?.url,
      title: openedTab?.title,
    });
  }
  notifySidePanelStateChanged();
  return groupAssistantContexts[groupId];
}

async function maybeAttachAgentOpenedTab(sourceTabId, openedTabId, reason, tabLike = {}) {
  if (sourceTabId === undefined || openedTabId === undefined) return null;
  const pending = peekPendingNavigationAction(sourceTabId);
  if (!pending) return null;
  if (bindings[sourceTabId] !== pending.session_id) return null;

  let openedTab = tabLike?.id ? tabLike : null;
  if (!openedTab) {
    try {
      openedTab = await chrome.tabs.get(openedTabId);
    } catch {}
  }
  const url = tabLike?.url || openedTab?.url || "";
  if (!isControllableUrl(url)) {
    if (isWaitingForFinalUrl(url)) {
      pendingOpenedTabCandidates.set(Number(openedTabId), Number(sourceTabId));
    }
    return null;
  }

  const consumed = consumePendingNavigationAction(sourceTabId);
  if (!consumed) return null;
  pendingOpenedTabCandidates.delete(Number(openedTabId));
  await attachOpenedTabToSessionGroup(sourceTabId, openedTabId, consumed.session_id);
  await bindSessionToTab(openedTabId, consumed.session_id, openedTab || { id: openedTabId, url });
  console.log("[Blade] attached agent-opened tab", {
    reason,
    sourceTabId,
    openedTabId,
    sessionId: consumed.session_id,
  });
  return { tabId: openedTabId, sessionId: consumed.session_id, reason };
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  debuggerAttached.delete(tabId);
  if (bindings[tabId] !== undefined) {
    send({ type: "tab_closed", tab_id: tabId });
    delete bindings[tabId];
    await saveBindings();
  }
  await removeTabFromAssistantGroup(tabId);
  pendingNavigationActions.delete(Number(tabId));
  pendingOpenedTabCandidates.delete(Number(tabId));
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
      await loadGroupAssistantContexts();
      sendResponse({
        wsState,
        user: authedUser,
        serverUrl: config.serverUrl || "",
        hasApiKey: Boolean(config.apiKey),
        hasAuth: Boolean(config.auth?.accessToken),
        authUser: config.auth?.user || null,
        authExpiresAt: config.auth?.expiresAt || null,
        bindings,
        groupAssistantContexts,
        tabToAssistantGroup,
      });
    } else if (msg.type === "popup:setConfig") {
      await chrome.storage.local.set({ serverUrl: msg.serverUrl, apiKey: msg.apiKey });
      disconnect();
      reconnectDelay = RECONNECT_MIN_MS;
      await connect();
      sendResponse({ success: true });
    } else if (msg.type === "sidepanel:login") {
      const auth = await loginWithBA();
      sendResponse({ success: true, user: auth.user });
    } else if (msg.type === "sidepanel:refreshAuth") {
      const auth = await refreshAuth(false);
      sendResponse({ success: true, user: auth?.user || null });
    } else if (msg.type === "sidepanel:getAuthToken") {
      const auth = await refreshAuth(Boolean(msg.forceRefresh));
      const config = auth ? { auth } : await getConfig();
      sendResponse({ success: true, accessToken: config.auth?.accessToken || null });
    } else if (msg.type === "sidepanel:logout") {
      await logoutFromBA();
      sendResponse({ success: true });
    } else if (msg.type === "sidepanel:bindCurrentTab") {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id || !msg.sessionId) throw new Error("无法绑定当前页面");
      await bindSessionToTab(tab.id, msg.sessionId, tab);
      sendResponse({ success: true, tabId: tab.id, title: tab.title, url: tab.url, connected: wsState === "connected" });
    } else if (msg.type === "sidepanel:getGroupAssistantContext") {
      const context = await getCurrentGroupAssistantContext();
      sendResponse({ success: true, context });
    } else if (msg.type === "sidepanel:updateGroupAssistantSession") {
      const context = await updateGroupAssistantSession(msg.groupId, msg.sessionId);
      sendResponse({ success: true, context });
    } else if (msg.type === "sidepanel:getTabAssistantContext") {
      const context = await getCurrentGroupAssistantContext();
      sendResponse({ success: true, context });
    } else if (msg.type === "sidepanel:updateTabAssistantSession") {
      const current = await getGroupAssistantContextForTab(msg.tabId);
      const context = await updateGroupAssistantSession(current?.groupId, msg.sessionId);
      sendResponse({ success: true, context });
    } else if (msg.type === "sidepanel:restoreSessionTab") {
      if (!msg.sessionId) throw new Error("缺少会话 ID");
      const result = await restoreSessionTab(msg.sessionId);
      sendResponse({ success: true, ...result });
    } else if (msg.type === "sidepanel:unbindSession") {
      const sessionId = msg.sessionId;
      await loadBindings();
      const tabIds = Object.entries(bindings)
        .filter(([, boundSessionId]) => boundSessionId === sessionId)
        .map(([tabId]) => Number(tabId));
      for (const tabId of tabIds) {
        await userUnbind(tabId);
      }
      sendResponse({ success: true, tabIds });
    } else if (msg.type === "sidepanel:setServerUrl") {
      await chrome.storage.local.set({ serverUrl: msg.serverUrl });
      await chrome.storage.local.remove(["apiKey", "auth"]);
      await chrome.storage.session.remove(["bindings", "tabAssistantContexts", "groupAssistantContexts", "tabToAssistantGroup"]);
      bindings = {};
      groupAssistantContexts = {};
      tabToAssistantGroup = {};
      disconnect();
      reconnectDelay = RECONNECT_MIN_MS;
      sendResponse({ success: true });
    } else if (msg.type === "popup:bindTab") {
      let tab = null;
      try {
        tab = await chrome.tabs.get(msg.tabId);
      } catch {}
      await bindSessionToTab(msg.tabId, msg.sessionId, tab);
      sendResponse({ success: true });
    } else if (msg.type === "popup:unbindTab") {
      await userUnbind(msg.tabId);
      sendResponse({ success: true });
    }
  })().catch((error) => {
    sendResponse({ success: false, error: error?.message || String(error) });
  });
  return true; // 异步 sendResponse
});

// ===== 以下为沿用 pi-browser-agent 的执行层（CDP + 注入脚本） =====

async function ensureTabGroup(tabId, existingGroupId = undefined) {
  try {
    let targetGroupId = existingGroupId;
    if (targetGroupId !== undefined && targetGroupId !== null) {
      try {
        await chrome.tabGroups.get(Number(targetGroupId));
      } catch {
        targetGroupId = undefined;
      }
    }
    const groupId = await chrome.tabs.group({
      tabIds: tabId,
      groupId: targetGroupId !== undefined ? Number(targetGroupId) : undefined,
    });
    await chrome.tabGroups.update(groupId, { title: "🤖 Blade", color: "purple", collapsed: false });
    return groupId;
  } catch (e) {
    console.warn("Tab group error:", e);
    return `fallback-${tabId}`;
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
async function setCursorDragging(tabId, dragging) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SET_CURSOR_DRAGGING", dragging }); } catch {}
}
async function setAgentIntent(tabId, text, state = "normal") {
  if (!tabId || !text) return;
  try { await chrome.tabs.sendMessage(tabId, { type: "SET_AGENT_INTENT", text, state }); } catch {}
}
async function clearAgentIntent(tabId) {
  if (!tabId) return;
  try { await chrome.tabs.sendMessage(tabId, { type: "CLEAR_AGENT_INTENT" }); } catch {}
}
async function hideControlLayer(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "HIDE_CONTROL_LAYER" }); } catch {}
}
async function showControlLayer(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "SHOW_CONTROL_LAYER" }); } catch {}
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
  const includeControlUi = Boolean(args.include_control_ui || args.includeControlUi);
  if (includeControlUi) await hideForToolUse(tabId);
  else await hideControlLayer(tabId);
  try {
    await sleep(100);
    const viewportMetrics = await getViewportMetrics(tabId);
    await attachDebugger(tabId);
    const result = await cdp(tabId, "Page.captureScreenshot", {
      format: args.format || "png",
      quality: args.quality || 80,
    });
    const dpr = Number(viewportMetrics.device_pixel_ratio || 1) || 1;
    const viewportWidth = Number(viewportMetrics.viewport_width || viewportMetrics.visual_viewport_width || 0) || 0;
    const viewportHeight = Number(viewportMetrics.viewport_height || viewportMetrics.visual_viewport_height || 0) || 0;
    return {
      image: result.data,
      format: args.format || "png",
      viewport_metrics: viewportMetrics,
      screenshot_width: Math.round(viewportWidth * dpr),
      screenshot_height: Math.round(viewportHeight * dpr),
      viewport_width: viewportWidth,
      viewport_height: viewportHeight,
      device_pixel_ratio: dpr,
      coordinate_space: "viewport_css_pixel",
    };
  } finally {
    // 截图失败也要恢复视觉指示和停止按钮
    if (includeControlUi) await showAfterToolUse(tabId);
    else await showControlLayer(tabId);
  }
}

async function executeIntent(tabId, args = {}) {
  if (args.clear || args.text === "" || args.description === "") {
    await clearAgentIntent(tabId);
    return { success: true, cleared: true };
  }
  const text = args.text || args.description;
  if (!text) return { error: "intent requires text or --clear", code: "invalid_args" };
  await setAgentIntent(tabId, text, args.state || "normal");
  return { success: true };
}

async function executeReadPage(tabId, args = {}) {
  await hideForToolUse(tabId);
  try {
    await sleep(50);
    const frameId = Number.isInteger(args.frameId) ? args.frameId : null;
    const readAllFrames = frameId === null && !args.refId;
    const target = frameId !== null
      ? { tabId, frameIds: [frameId] }
      : (readAllFrames ? { tabId, allFrames: true } : { tabId });
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target,
        func: (filter, depth, maxChars, refId) => {
          return window.__generateAccessibilityTree(filter, depth, maxChars, refId);
        },
        args: [args.filter || "all", args.depth || 15, args.maxChars || null, args.refId || null],
      });
    } catch (e) {
      if (frameId !== null) {
        return { error: "Frame frame_" + frameId + " not found", code: "frame_not_found" };
      }
      results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (filter, depth, maxChars, refId) => {
          return window.__generateAccessibilityTree(filter, depth, maxChars, refId);
        },
        args: [args.filter || "all", args.depth || 15, args.maxChars || null, args.refId || null],
      });
    }
    const readableResults = results
      .map((item) => ({ frameId: item.frameId ?? 0, result: item.result }))
      .filter((item) => item.result && !item.result.error);
    if (readableResults.length === 0) {
      const first = results[0]?.result;
      if (first?.error) return first;
      if (frameId !== null) return { error: "Frame frame_" + frameId + " not found", code: "frame_not_found" };
      return await fallbackReadPageSnapshot(tabId, args, results);
    }

    const main = readableResults.find((item) => item.frameId === 0) || readableResults[0];
    const mergedPageContent = readableResults
      .map((item) => {
        const content = item.result.pageContent || "";
        if (!content) return "";
        if (item.frameId === 0) return content;
        const rewritten = rewriteFrameRefsInContent(content, item.frameId);
        return `iframe frame_${item.frameId}\n${rewritten}`;
      })
      .filter(Boolean)
      .join("\n");
    const pageContent = limitMergedPageContent(mergedPageContent, args.maxChars);

    return {
      ...main.result,
      pageContent,
      viewport_metrics: await getViewportMetrics(tabId),
      summary: mergeReadSummaries(readableResults.map((item) => item.result.summary)),
      hint: frameId !== null
        ? [main.result.hint, "当前为 iframe frame_" + frameId + " 的局部读取。"]
          .filter(Boolean)
          .join(" ")
        : readableResults.length > 1
        ? [main.result.hint, "页面包含 iframe；iframe 内元素会显示为 frame_<id>:ref_<n>。"]
          .filter(Boolean)
          .join(" ")
        : main.result.hint,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}

async function fallbackReadPageSnapshot(tabId, args = {}, scriptResults = []) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (maxChars) => {
        const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
        const visible = (node) => {
          if (!node?.getBoundingClientRect) return false;
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 &&
            rect.bottom > 0 && rect.top < window.innerHeight &&
            rect.right > 0 && rect.left < window.innerWidth &&
            style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
        };
        const describe = (node) => {
          const rect = node.getBoundingClientRect();
          const tag = node.tagName?.toLowerCase() || "element";
          const role = node.getAttribute?.("role") || "";
          const label = clean(
            node.getAttribute?.("aria-label") ||
            node.getAttribute?.("placeholder") ||
            node.innerText ||
            node.textContent ||
            node.value
          ).slice(0, 100);
          const ref = window.__assignPiRef ? window.__assignPiRef(node) : "";
          const parts = [tag];
          if (role) parts.push(`role="${role}"`);
          if (label) parts.push(`"${label}"`);
          if (ref) parts.push(`[${ref}]`);
          parts.push(`rect="${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}"`);
          return parts.join(" ");
        };
        const nodes = Array.from(document.querySelectorAll([
          "button",
          "a[href]",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='link']",
          "[role='menuitem']",
          "[role='option']",
          "[contenteditable='true']",
          "h1",
          "h2",
          "h3",
        ].join(","))).filter(visible);
        let lines = nodes.map(describe).filter(Boolean).slice(0, 80);
        if (lines.length === 0) {
          const bodyText = clean(document.body?.innerText || document.body?.textContent || "").slice(0, 2000);
          if (bodyText) lines = [`visible_text "${bodyText}"`];
        }
        let pageContent = lines.join("\n");
        if (maxChars && pageContent.length > Number(maxChars)) {
          pageContent = pageContent.slice(0, Number(maxChars));
        }
        return {
          title: document.title || "",
          url: location.href,
          pageContent,
          summary: {
            read_fallback: true,
            code: "read_page_no_accessibility_result",
            interactive_count: lines.length,
          },
          hint: "页面结构读取失败，已返回可见内容兜底快照；能看到 ref 时优先使用 ref，无法确认目标时先截图或请用户确认。",
          fallback_reason: "read_page_no_accessibility_result",
        };
      },
      args: [args.maxChars || null],
    });
    return results[0]?.result || {
      error: "No result",
      code: "read_page_no_accessibility_result",
      script_result_count: scriptResults.length,
    };
  } catch (e) {
    return {
      error: "No result",
      code: "read_page_no_accessibility_result",
      detail: e?.message || String(e),
      script_result_count: scriptResults.length,
    };
  }
}

function rewriteFrameRefsInContent(content, frameId) {
  return String(content || "")
    .replace(/\[(ref_\d+)\]/g, `[frame_${frameId}:$1]`)
    .replace(/(\b(?:[a-z_]*ref|ref)=")(ref_\d+)(")/g, `$1frame_${frameId}:$2$3`);
}

function limitMergedPageContent(content, maxChars) {
  const limit = Number(maxChars);
  if (!limit || !Number.isFinite(limit) || content.length <= limit) return content;
  const truncated = content.slice(0, limit);
  const lastNewline = truncated.lastIndexOf("\n");
  const prefix = lastNewline > 0 ? truncated.slice(0, lastNewline) : truncated;
  return prefix + `\n[truncated: ${content.length} chars total, showing first ${limit}. Use filter="interactive" or refId to narrow scope]`;
}

function mergeReadSummaries(summaries) {
  const merged = {};
  let interactiveCount = 0;
  let overlayCount = 0;
  let activeOverlayKind = "";
  const popupSummary = {
    blocking_dialogs: 0,
    control_popups: 0,
    hidden_residue_count: 0,
    active_popup_type: "",
    visible_dialog_title: "",
    visible_dialog_rect: "",
  };
  const options = [];
  let preferredConversation = null;
  for (const summary of summaries || []) {
    if (!summary) continue;
    interactiveCount += Number(summary.interactive_count || 0);
    overlayCount += Number(summary.overlay_count || 0);
    if (!activeOverlayKind && summary.active_overlay_kind) {
      activeOverlayKind = summary.active_overlay_kind;
    }
    merged.has_dialog = Boolean(merged.has_dialog || summary.has_dialog);
    merged.has_control_popup = Boolean(merged.has_control_popup || summary.has_control_popup);
    if (!merged.active_popup_type && summary.active_popup_type) {
      merged.active_popup_type = summary.active_popup_type;
    } else if (merged.active_popup_type !== "date_picker" && summary.active_popup_type === "date_picker") {
      merged.active_popup_type = summary.active_popup_type;
    }
    if (summary.popup_summary) {
      popupSummary.blocking_dialogs += Number(summary.popup_summary.blocking_dialogs || 0);
      popupSummary.control_popups += Number(summary.popup_summary.control_popups || 0);
      popupSummary.hidden_residue_count += Number(summary.popup_summary.hidden_residue_count || 0);
      if (!popupSummary.active_popup_type && summary.popup_summary.active_popup_type) {
        popupSummary.active_popup_type = summary.popup_summary.active_popup_type;
      } else if (popupSummary.active_popup_type !== "date_picker" && summary.popup_summary.active_popup_type === "date_picker") {
        popupSummary.active_popup_type = summary.popup_summary.active_popup_type;
      }
      if (!popupSummary.visible_dialog_title && summary.popup_summary.visible_dialog_title) {
        popupSummary.visible_dialog_title = summary.popup_summary.visible_dialog_title;
      }
      if (!popupSummary.visible_dialog_rect && summary.popup_summary.visible_dialog_rect) {
        popupSummary.visible_dialog_rect = summary.popup_summary.visible_dialog_rect;
      }
    }
    merged.has_iframe = Boolean(merged.has_iframe || summary.has_iframe);
    merged.has_tablist = Boolean(merged.has_tablist || summary.has_tablist);
    merged.page_busy = Boolean(merged.page_busy || summary.page_busy);
    merged.input_ready = Boolean(merged.input_ready || summary.input_ready);
    if (!merged.active_region && summary.active_region) merged.active_region = summary.active_region;
    if (Array.isArray(summary.visible_options)) options.push(...summary.visible_options);
    if (
      summary.input_ready &&
      !summary.page_busy &&
      (summary.latest_question || (Array.isArray(summary.visible_options) && summary.visible_options.length > 0))
    ) {
      preferredConversation = summary;
    } else if (!preferredConversation && (summary.latest_question || Array.isArray(summary.visible_options))) {
      preferredConversation = summary;
    }
  }
  merged.interactive_count = interactiveCount;
  if (overlayCount > 0) {
    merged.overlay_count = overlayCount;
    merged.active_overlay_kind = activeOverlayKind;
  }
  if (
    popupSummary.blocking_dialogs ||
    popupSummary.control_popups ||
    popupSummary.hidden_residue_count ||
    popupSummary.active_popup_type ||
    popupSummary.visible_dialog_title
  ) {
    merged.popup_summary = popupSummary;
  }
  if (preferredConversation?.latest_question) {
    merged.latest_question = preferredConversation.latest_question;
  }
  if (Array.isArray(preferredConversation?.visible_options) && preferredConversation.visible_options.length > 0) {
    merged.visible_options = preferredConversation.visible_options.slice(0, 12);
  } else if (options.length > 0) {
    merged.visible_options = [...new Set(options)].slice(0, 12);
  }
  return merged;
}

function parseFrameRef(refId) {
  const match = /^frame_(\d+):(ref_\d+)$/.exec(refId || "");
  if (!match) return { refId, target: {} };
  return { refId: match[2], target: { frameIds: [Number(match[1])] } };
}

function isSafeUploadPath(path) {
  const value = String(path || "").trim();
  if (!value) return { ok: false, error: "upload requires --path", code: "file_not_found" };
  if (/[\*\?]/.test(value)) return { ok: false, error: "upload path must be a single explicit file, not a glob", code: "permission_denied" };
  if (/[\\/]$/.test(value)) return { ok: false, error: "upload path points to a directory, not a file", code: "permission_denied" };
  return { ok: true, path: value };
}

async function rejectIfBladeOverlayAt(tabId, x, y) {
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    func: (x, y) => {
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
        return {
          error: "目标属于 Blade 浏览器控制层，不是网页业务内容",
          code: "blade_control_overlay",
        };
      }
      return { ok: true };
    },
    args: [x, y],
  });
  return result[0]?.result || { ok: true };
}

async function executeClick(tabId, args) {
  if (!args.ref_id && args.x !== undefined && args.y !== undefined) {
    const overlay = await rejectIfBladeOverlayAt(tabId, args.x, args.y);
    if (overlay?.error) return overlay;
  }
  await hideForToolUse(tabId);
  let x, y;
  let coordinateHit = null;
  try {
    await sleep(50);
    if (args.ref_id) {
      const parsed = parseFrameRef(args.ref_id);
      if (parsed.target.frameIds) {
        const result = await chrome.scripting.executeScript({
          target: { tabId, ...parsed.target },
          func: (refId) => {
            const clickablePointForRef = (refId) => {
              const el = window.__piElementMap[refId]?.deref();
              if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
              if (el.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
                return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
              }
              const fileInput = el.matches?.("input[type='file']")
                ? el
                : el.querySelector?.("input[type='file']");
              if (fileInput) {
                return {
                  error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
                  code: "native_dialog_not_supported",
                };
              }
              if (el.tagName?.toLowerCase() === "label") {
                const target = el.ownerDocument.getElementById(el.getAttribute("for") || "");
                if (target?.matches?.("input[type='file']")) {
                  return {
                    error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
                    code: "native_dialog_not_supported",
                  };
                }
              }
              const looksLikeUploadTrigger = (node) => {
                const text = (node.innerText || node.textContent || node.getAttribute?.("aria-label") || "")
                  .replace(/\s+/g, " ")
                  .trim();
                const cls = String(node.className || "");
                const uploadRoot = node.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']");
                const hasFileInput = Boolean(node.matches?.("input[type='file']") || node.querySelector?.("input[type='file']"));
                const uploadText = /上传|附件|选择文件|选择附件|upload|file/i.test(text);
                return Boolean(hasFileInput || uploadText || (uploadRoot && uploadText) || (/upload/i.test(cls) && uploadText));
              };
              if (!el.matches?.("input[type='file']") && looksLikeUploadTrigger(el)) {
                const uploadRoot = el.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']") || el.parentElement;
                const nearbyInput = uploadRoot?.querySelector?.("input[type='file']") ||
                  el.parentElement?.querySelector?.("input[type='file']");
                return {
                  error: nearbyInput
                    ? "该目标会打开系统原生文件选择框；请先 read 获取 upload_summary 的 file_input ref，再使用 upload --ref <file-input-ref> --path <path>"
                    : "该目标看起来是上传触发按钮，但当前页面没有暴露可自动设置的 input[type=file]；不要点击系统文件框",
                  code: "native_dialog_not_supported",
                };
              }
              el.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
              const rect = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              const visible =
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                style.opacity !== "0" &&
                rect.width > 0 &&
                rect.height > 0 &&
                rect.bottom > 0 &&
                rect.top < window.innerHeight &&
                rect.right > 0 &&
                rect.left < window.innerWidth;
              if (!visible) {
                return {
                  error: "Element " + refId + " is not visible or clickable. The ref may be stale; run read again.",
                  code: "element_not_clickable",
                };
              }
              const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
              const left = clamp(rect.left, 1, window.innerWidth - 1);
              const right = clamp(rect.right, 1, window.innerWidth - 1);
              const top = clamp(rect.top, 1, window.innerHeight - 1);
              const bottom = clamp(rect.bottom, 1, window.innerHeight - 1);
              const xs = [0.5, 0.25, 0.75].map((p) => clamp(left + (right - left) * p, 1, window.innerWidth - 1));
              const ys = [0.5, 0.25, 0.75].map((p) => clamp(top + (bottom - top) * p, 1, window.innerHeight - 1));
              let hitControl = false;
              for (const y of ys) {
                for (const x of xs) {
                  const hit = document.elementFromPoint(x, y);
                  if (hit?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
                    hitControl = true;
                    continue;
                  }
                  if (hit && (hit === el || el.contains(hit) || hit.contains(el))) {
                    return { x, y };
                  }
                }
              }
              return {
                error: hitControl
                  ? "Element " + refId + " is obscured by browser-control UI. Run read again or retry after scrolling."
                  : "Element " + refId + " is covered by another element. Run read again or choose a visible control.",
                code: hitControl ? "element_obscured_by_control_ui" : "element_not_clickable",
                suspected_control_overlay_misclick: hitControl || undefined,
              };
            };
            const point = clickablePointForRef(refId);
            if (point.error) return point;
            const el = window.__piElementMap[refId]?.deref();
            const eventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: point.x,
              clientY: point.y,
              button: 0,
              buttons: 1,
            };
            const dispatchPointer = (type, buttons) => {
              const init = { ...eventInit, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons };
              if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent(type, init));
            };
            dispatchPointer("pointerover", 0);
            dispatchPointer("pointerenter", 0);
            el.dispatchEvent(new MouseEvent("mouseover", { ...eventInit, buttons: 0 }));
            el.dispatchEvent(new MouseEvent("mouseenter", { ...eventInit, buttons: 0 }));
            dispatchPointer("pointerdown", 1);
            el.dispatchEvent(new MouseEvent("mousedown", eventInit));
            dispatchPointer("pointerup", 0);
            el.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
            el.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
            return { success: true };
          },
          args: [parsed.refId],
        });
        const value = result[0]?.result;
        if (value?.error) return value;
        await sleep(500);
        return { success: true };
      }
      const coords = await getElementCoords(tabId, args.ref_id);
      if (coords.error) return coords;
      x = coords.x; y = coords.y;
    } else if (args.x !== undefined && args.y !== undefined) {
      x = args.x; y = args.y;
      coordinateHit = await hitTestPoint(tabId, x, y);
      const coordinateGuard = validateCoordinateClickTarget(coordinateHit, args.expected_text);
      if (coordinateGuard) return coordinateGuard;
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
    return {
      success: true,
      x,
      y,
      hit: coordinateHit?.clickable || coordinateHit?.hit || undefined,
      hit_test: coordinateHit || undefined,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}

async function executeDrag(tabId, args) {
  const steps = Math.max(4, Math.min(60, Number(args.steps) || 18));
  const durationMs = Math.max(120, Math.min(3000, Number(args.duration_ms || args.durationMs) || 700));
  const refArgs = ["from_ref", "handle_ref", "item_ref", "to_ref", "before_ref", "after_ref"]
    .filter((key) => args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== "");
  if (refArgs.length > 0) {
    return {
      error: "drag only supports coordinates; use --from-x --from-y --to-x --to-y. Use read rect/drop points to choose coordinates.",
      code: "drag_requires_coordinates",
      unsupported_args: refArgs,
    };
  }

  let fromSpec;
  if (args.from_x !== undefined && args.from_y !== undefined) {
    fromSpec = { x: Number(args.from_x), y: Number(args.from_y), mode: "coordinate" };
  } else {
    return { error: "drag requires --from-x and --from-y", code: "invalid_args" };
  }

  let toSpec;
  if (args.to_x !== undefined && args.to_y !== undefined) {
    toSpec = { x: Number(args.to_x), y: Number(args.to_y), mode: "coordinate" };
  } else {
    return { error: "drag requires --to-x and --to-y", code: "invalid_args" };
  }

  const attempts = [];

  await hideForToolUse(tabId);
  try {
    await sleep(50);
    const fromResolved = await resolveViewportPoint(tabId, fromSpec);
    if (fromResolved.error) return fromResolved;
    const toResolved = await resolveViewportPoint(tabId, toSpec);
    if (toResolved.error) return toResolved;
    const from = fromResolved.point;
    const to = toResolved.point;
    if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
      return { error: "drag coordinates must be finite numbers", code: "invalid_args" };
    }
    if (fromResolved.hit?.code === "blade_control_overlay" || toResolved.hit?.code === "blade_control_overlay") {
      return {
        error: "drag coordinate hits Blade control overlay",
        code: "blade_control_overlay",
        from_hit: fromResolved.hit,
        to_hit: toResolved.hit,
        viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
      };
    }

    const beforeOrder = await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    attempts.push(await performCdpDrag(tabId, fromResolved, toResolved, toSpec, steps, durationMs));
    let afterOrder = await getDragOrderSignatureFromPoint(tabId, to.x, to.y) || await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    if (!orderChanged(beforeOrder, afterOrder)) {
      attempts.push(await performDomPointerDrag(tabId, "", "", from, to, steps));
      afterOrder = await getDragOrderSignatureFromPoint(tabId, to.x, to.y) || await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    }
    const dispatched = attempts.some((attempt) => attempt && attempt.ok !== false);
    if (!dispatched) {
      return {
        error: "drag dispatch failed",
        code: "drag_dispatch_failed",
        from,
        to,
        from_resolved: fromResolved,
        to_resolved: toResolved,
        from_hit: fromResolved.hit,
        to_hit: toResolved.hit,
        viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
        steps,
        target_mode: "coordinate",
        attempts,
      };
    }
    const changed = orderChanged(beforeOrder, afterOrder);
    return {
      success: true,
      verified: changed,
      code: changed ? "drag_order_changed" : "drag_dispatched_but_order_unchanged",
      from,
      to,
      from_resolved: fromResolved,
      to_resolved: toResolved,
      from_hit: fromResolved.hit,
      to_hit: toResolved.hit,
      viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
      steps,
      actual_path: attempts[0]?.path || null,
      target_mode: "coordinate",
      before_order: beforeOrder?.items || null,
      after_order: afterOrder?.items || null,
      attempts,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}

async function resolveViewportPoint(tabId, spec) {
  if (spec.mode === "coordinate") {
    const x = Number(spec.x);
    const y = Number(spec.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { error: "drag coordinates must be finite numbers", code: "invalid_args" };
    }
    const metrics = await getViewportMetrics(tabId);
    const point = normalizeViewportPoint(x, y, metrics);
    const hit = await hitTestPoint(tabId, point.x, point.y);
    return {
      point,
      hit,
      viewport_metrics: metrics,
      coordinate_epoch: await getCoordinateEpoch(tabId),
      coordinate_space: "viewport_css_pixel",
      input_coordinate_space: "viewport_css_pixel",
      source: "coordinate",
    };
  }

  const parsed = parseFrameRef(spec.refId || "");
  if (parsed.target.frameIds) {
    const coords = await getElementCoords(tabId, spec.refId);
    if (coords.error) return coords;
    const metrics = await getViewportMetrics(tabId);
    const point = normalizeViewportPoint(coords.x, coords.y, metrics);
    const hit = await hitTestPoint(tabId, point.x, point.y);
    return { point, hit, viewport_metrics: metrics, coordinate_epoch: await getCoordinateEpoch(tabId), coordinate_space: "viewport_css_pixel", source: "frame_ref", refId: spec.refId };
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (spec) => {
      const controlSelector = "#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble";
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const ensureLayoutTracker = () => {
        if (window.__bladeCoordinateTrackerInstalled) return;
        window.__bladeCoordinateTrackerInstalled = true;
        window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1;
        const bump = () => { window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1; };
        const bumpForMutations = (mutations) => {
          if (mutations?.every?.((mutation) => mutation.target?.closest?.(controlSelector))) return;
          bump();
        };
        window.addEventListener("scroll", bump, true);
        window.addEventListener("resize", bump, true);
        window.visualViewport?.addEventListener?.("scroll", bump, true);
        window.visualViewport?.addEventListener?.("resize", bump, true);
        try {
          new MutationObserver(bumpForMutations).observe(document.documentElement, {
            attributes: true,
            childList: true,
            subtree: true,
          });
        } catch {}
      };
      ensureLayoutTracker();
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const layoutSeq = () => Number(window.__bladeCoordinateLayoutSeq || 0);
      const metrics = () => ({
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight,
        scroll_x: window.scrollX,
        scroll_y: window.scrollY,
        device_pixel_ratio: window.devicePixelRatio || 1,
        page_scale_factor: window.visualViewport?.scale || 1,
        visual_viewport_width: window.visualViewport?.width || window.innerWidth,
        visual_viewport_height: window.visualViewport?.height || window.innerHeight,
        visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
        visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
        layout_seq: layoutSeq(),
        control_layer_hidden: true,
        url: location.href,
      });
      const epoch = () => ({
        url: location.href,
        scroll_x: window.scrollX,
        scroll_y: window.scrollY,
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight,
        visual_viewport_width: window.visualViewport?.width || window.innerWidth,
        visual_viewport_height: window.visualViewport?.height || window.innerHeight,
        visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
        visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
        visual_viewport_scale: window.visualViewport?.scale || 1,
        device_pixel_ratio: window.devicePixelRatio || 1,
        layout_seq: layoutSeq(),
        control_layer_hidden: true,
      });
      const visible = (node) => {
        if (!node?.getBoundingClientRect) return false;
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
          rect.right > 0 && rect.left < window.innerWidth && style.display !== "none" &&
          style.visibility !== "hidden" && style.opacity !== "0";
      };
      const describe = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName?.toLowerCase() || "",
          role: el.getAttribute?.("role") || "",
          text: ((el.innerText || el.textContent || el.getAttribute?.("aria-label") || "") + "").replace(/\s+/g, " ").trim().slice(0, 120),
          ref: window.__assignPiRef ? window.__assignPiRef(el) : "",
          rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
        };
      };
      const hitAt = (point, owner) => {
        const node = document.elementFromPoint(point.x, point.y);
        const control = node?.closest?.(controlSelector);
        const clickable = node?.closest?.("button,a,input,textarea,select,[role='button'],[role='option'],[draggable='true'],[data-dnd-kit-draggable],[data-sortable-handle]");
        return {
          x: point.x,
          y: point.y,
          code: control ? "blade_control_overlay" : "ok",
          hit: describe(node),
          clickable: describe(clickable),
          matches_ref: Boolean(owner && node && (node === owner || owner.contains(node) || node.contains(owner))),
        };
      };
      const interactiveAt = (hitNode, owner) => {
        const interactive = hitNode?.closest?.("button,a,input,textarea,select,[role='button'],[role='checkbox'],[role='radio']");
        if (!interactive) return null;
        if (interactive === owner) return null;
        if (owner?.matches?.("button,a,input,textarea,select,[role='button'],[role='checkbox'],[role='radio']")) return null;
        return interactive;
      };
      const bestPointIn = (node, owner = node, preferred = [], options = {}) => {
        const rect = node.getBoundingClientRect();
        const left = clamp(rect.left, 1, window.innerWidth - 1);
        const right = clamp(rect.right, 1, window.innerWidth - 1);
        const top = clamp(rect.top, 1, window.innerHeight - 1);
        const bottom = clamp(rect.bottom, 1, window.innerHeight - 1);
        const candidateInputs = [
          ...preferred,
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.2, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.8, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.25 },
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.75 },
        ];
        const candidates = candidateInputs.map((point, index) => ({
          x: Math.round(clamp(point.x, 1, window.innerWidth - 1)),
          y: Math.round(clamp(point.y, 1, window.innerHeight - 1)),
          kind: point.kind || (index < preferred.length ? "preferred" : "fallback"),
        }));
        const rejected_points = [];
        for (const point of candidates) {
          const hit = hitAt(point, owner);
          const badInteractive = options.avoidInteractive ? interactiveAt(document.elementFromPoint(point.x, point.y), owner) : null;
          if (hit.code === "blade_control_overlay") {
            rejected_points.push({ point, hit, reason: "blade_control_overlay" });
            continue;
          }
          if (!hit.matches_ref) {
            rejected_points.push({ point, hit, reason: "does_not_match_ref" });
            continue;
          }
          if (badInteractive) {
            rejected_points.push({ point, hit, reason: "interactive_child", interactive: describe(badInteractive) });
            continue;
          }
          return { point: { x: point.x, y: point.y }, hit, candidate_points: candidates, rejected_points };
        }
        const point = candidates[0];
        return { point: { x: point.x, y: point.y }, hit: hitAt(point, owner), candidate_points: candidates, rejected_points };
      };
      const findDragHandle = (root) => {
        const selectors = [
          "[data-sortable-handle]",
          "[data-dnd-kit-draggable]",
          "[data-rbd-drag-handle-draggable-id]",
          "[aria-label*='拖']",
          "[aria-label*='drag' i]",
          "[class*='drag' i]",
          "[class*='handle' i]",
          "[draggable='true']",
        ];
        for (const selector of selectors) {
          if (root.matches?.(selector)) return { node: root, kind: "item" };
          const found = root.querySelector?.(selector);
          if (found && visible(found)) return { node: found, kind: "explicit" };
        }
        const cursorHandle = Array.from(root.querySelectorAll?.("*") || []).find((node) => {
          if (!visible(node)) return false;
          const cursor = getComputedStyle(node).cursor;
          return cursor === "grab" || cursor === "grabbing" || cursor === "move";
        });
        if (cursorHandle) return { node: cursorHandle, kind: "explicit" };
        return { node: root, kind: "item" };
      };

      const root = window.__piElementMap[spec.refId]?.deref();
      if (!root) return { error: "Element " + spec.refId + " not found", code: "element_not_found" };
      if (!root.isConnected) return { error: "Element " + spec.refId + " is stale or detached; run read again.", code: "stale_ref_or_not_visible" };
      if (root.closest?.(controlSelector)) return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
      const scroll_before = metrics();
      root.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      await nextFrame();
      await nextFrame();
      const scroll_after = metrics();
      if (!visible(root)) return { error: "Element " + spec.refId + " is stale or not visible", code: "stale_ref_or_not_visible" };

      let target = root;
      let handle_kind = "";
      let preferred = [];
      let avoidInteractive = false;
      if (spec.mode === "drag_start") {
        const handle = findDragHandle(root);
        target = handle.node;
        handle_kind = handle.kind;
        const rect = target.getBoundingClientRect();
        const leftInset = Math.max(12, Math.min(42, rect.width * 0.18));
        preferred = handle.kind === "explicit"
          ? [{ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, kind: "explicit_handle_center" }]
          : [
              { x: rect.left + leftInset, y: rect.top + rect.height / 2, kind: "item_left_drag_zone" },
              { x: rect.left + Math.max(18, rect.width * 0.28), y: rect.top + rect.height / 2, kind: "item_content_drag_zone" },
            ];
        avoidInteractive = true;
      }
      const rect = target.getBoundingClientRect();
      if (spec.mode === "insert") {
        const inset = Math.max(4, Math.min(12, rect.height * 0.16));
        const leftInset = Math.max(18, Math.min(64, rect.width * 0.22));
        const y = spec.position === "before" ? rect.top + inset : rect.bottom - inset;
        preferred = [
          { x: rect.left + leftInset, y, kind: spec.position === "before" ? "before_left_insert_zone" : "after_left_insert_zone" },
          { x: rect.left + Math.max(24, rect.width * 0.32), y, kind: spec.position === "before" ? "before_content_insert_zone" : "after_content_insert_zone" },
        ];
        avoidInteractive = true;
      }
      const resolved = bestPointIn(target, target, preferred, { avoidInteractive });
      const targetRect = target.getBoundingClientRect();
      if (!resolved.hit?.matches_ref || resolved.hit?.code === "blade_control_overlay") {
        return {
          error: "Resolved coordinate does not hit the requested element",
          code: resolved.hit?.code === "blade_control_overlay" ? "blade_control_overlay" : "coordinate_mismatch",
          refId: spec.refId,
          mode: spec.mode,
          candidate_points: resolved.candidate_points,
          rejected_points: resolved.rejected_points,
          hit: resolved.hit,
          coordinate_epoch: epoch(),
        };
      }
      return {
        point: resolved.point,
        hit: resolved.hit,
        candidate_points: resolved.candidate_points,
        rejected_points: resolved.rejected_points,
        refId: spec.refId,
        mode: spec.mode,
        position: spec.position || "",
        handle_ref: window.__assignPiRef ? window.__assignPiRef(target) : spec.refId,
        handle_kind,
        rect: {
          left: Math.round(targetRect.left),
          top: Math.round(targetRect.top),
          width: Math.round(targetRect.width),
          height: Math.round(targetRect.height),
        },
        coordinate_space: "viewport_css_pixel",
        coordinate_epoch: epoch(),
        scroll_before,
        scroll_after,
        viewport_metrics: metrics(),
      };
    },
    args: [spec],
  });
  return results[0]?.result || { error: "Script failed" };
}

async function getCoordinateEpoch(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (!window.__bladeCoordinateTrackerInstalled) {
          window.__bladeCoordinateTrackerInstalled = true;
          window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1;
          const controlSelector = "#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble";
          const bump = () => { window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1; };
          const bumpForMutations = (mutations) => {
            if (mutations?.every?.((mutation) => mutation.target?.closest?.(controlSelector))) return;
            bump();
          };
          window.addEventListener("scroll", bump, true);
          window.addEventListener("resize", bump, true);
          window.visualViewport?.addEventListener?.("scroll", bump, true);
          window.visualViewport?.addEventListener?.("resize", bump, true);
          try {
            new MutationObserver(bumpForMutations).observe(document.documentElement, {
              attributes: true,
              childList: true,
              subtree: true,
            });
          } catch {}
        }
        return {
          url: location.href,
          scroll_x: window.scrollX,
          scroll_y: window.scrollY,
          viewport_width: window.innerWidth,
          viewport_height: window.innerHeight,
          visual_viewport_width: window.visualViewport?.width || window.innerWidth,
          visual_viewport_height: window.visualViewport?.height || window.innerHeight,
          visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
          visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
          visual_viewport_scale: window.visualViewport?.scale || 1,
          device_pixel_ratio: window.devicePixelRatio || 1,
          layout_seq: Number(window.__bladeCoordinateLayoutSeq || 0),
          control_layer_hidden: true,
        };
      },
    });
    return results[0]?.result || {};
  } catch {
    return {};
  }
}

function normalizeViewportPoint(x, y, metrics = {}) {
  const width = Number(metrics.visual_viewport_width || metrics.viewport_width || 0);
  const height = Number(metrics.visual_viewport_height || metrics.viewport_height || 0);
  const maxX = width > 2 ? width - 1 : Number.POSITIVE_INFINITY;
  const maxY = height > 2 ? height - 1 : Number.POSITIVE_INFINITY;
  return {
    x: Math.round(Math.min(maxX, Math.max(1, Number(x)))),
    y: Math.round(Math.min(maxY, Math.max(1, Number(y)))),
  };
}

async function performCdpDrag(tabId, fromResolved, toResolved, toSpec, steps, durationMs) {
  const from = fromResolved.point;
  let to = toResolved.point;
  const attempt = {
    strategy: "cdp_coordinate_mouse_only",
    from,
    to,
    coordinate_only: true,
    from_epoch: fromResolved.coordinate_epoch || null,
    to_epoch: toResolved.coordinate_epoch || null,
    scroll_retargets: [],
  };
  try {
    let currentEpoch = toResolved.coordinate_epoch || await getCoordinateEpoch(tabId);
    let activation = activationPoint(from, to);
    let path = buildRealDragPath(from, activation, to, steps);
    attempt.path = path.map(formatPathPoint);
    await updateCursor(tabId, from.x, from.y);
    await sleep(120);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: from.x, y: from.y, button: "none", pointerType: "mouse",
    });
    await sleep(80);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse",
    });
    await setCursorDragging(tabId, true);
    await sleep(160);
    const activationPointInPath = path[1];
    await updateCursor(tabId, activationPointInPath.x, activationPointInPath.y);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: activationPointInPath.x, y: activationPointInPath.y, button: "left", buttons: 1, pointerType: "mouse",
    });
    await sleep(120);
    let remaining = path.slice(2);
    let cursorPoint = activationPointInPath;
    for (let i = 0; i < remaining.length; i++) {
      const point = remaining[i];
      await updateCursor(tabId, point.x, point.y);
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x: point.x, y: point.y, button: "left", buttons: 1, pointerType: "mouse",
      });
      cursorPoint = point;
      await sleep(durationMs / steps);
      const nextEpoch = await getCoordinateEpoch(tabId);
      if (toSpec?.refId && coordinateEpochChanged(currentEpoch, nextEpoch)) {
        const retarget = await resolveViewportPoint(tabId, toSpec);
        if (!retarget.error) {
          to = retarget.point;
          attempt.to = to;
          attempt.scroll_retargets.push({
            at_path_index: point.index,
            from_epoch: currentEpoch,
            to_epoch: retarget.coordinate_epoch || nextEpoch,
            to,
            resolved: retarget,
          });
          currentEpoch = retarget.coordinate_epoch || nextEpoch;
          const remainingSteps = Math.max(2, remaining.length - i - 1);
          remaining = buildRetargetPath(cursorPoint, to, remainingSteps);
          attempt.path.push(...remaining.map(formatPathPoint));
          i = -1;
        } else {
          attempt.scroll_retarget_error = retarget;
          currentEpoch = nextEpoch;
        }
      }
    }
    await sleep(160);
    const releaseEpoch = await getCoordinateEpoch(tabId);
    if (toSpec?.refId && coordinateEpochChanged(currentEpoch, releaseEpoch)) {
      const releaseResolved = await resolveViewportPoint(tabId, toSpec);
      if (!releaseResolved.error) {
        to = releaseResolved.point;
        attempt.release_resolved = releaseResolved;
        attempt.to = to;
        const hover = { x: to.x, y: to.y, kind: "release_retarget" };
        attempt.path.push(hover);
        await updateCursor(tabId, to.x, to.y);
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: to.x, y: to.y, button: "left", buttons: 1, pointerType: "mouse",
        });
        await sleep(120);
      } else {
        attempt.release_resolve_error = releaseResolved;
      }
    }
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse",
    });
    await setCursorDragging(tabId, false);
    await updateCursor(tabId, to.x, to.y);
    await sleep(300);
    attempt.ok = true;
  } catch (e) {
    await setCursorDragging(tabId, false);
    attempt.ok = false;
    attempt.error = e?.message || String(e);
  }
  return attempt;
}

function coordinateEpochChanged(left = {}, right = {}) {
  return Boolean(
    left.url !== right.url ||
    Number(left.scroll_x) !== Number(right.scroll_x) ||
    Number(left.scroll_y) !== Number(right.scroll_y) ||
    Number(left.viewport_width) !== Number(right.viewport_width) ||
    Number(left.viewport_height) !== Number(right.viewport_height) ||
    Number(left.visual_viewport_width) !== Number(right.visual_viewport_width) ||
    Number(left.visual_viewport_height) !== Number(right.visual_viewport_height) ||
    Number(left.visual_viewport_offset_left) !== Number(right.visual_viewport_offset_left) ||
    Number(left.visual_viewport_offset_top) !== Number(right.visual_viewport_offset_top) ||
    Number(left.visual_viewport_scale) !== Number(right.visual_viewport_scale) ||
    Number(left.layout_seq) !== Number(right.layout_seq)
  );
}

function formatPathPoint(point) {
  return { x: Math.round(point.x), y: Math.round(point.y), kind: point.kind || "" };
}

function buildRetargetPath(from, to, steps) {
  return linearDragPath(from, to, Math.max(2, steps)).map((point, index) => ({
    ...point,
    index,
    kind: index === steps - 1 ? "retarget_hover" : "retarget",
  }));
}

function buildRealDragPath(from, activation, to, steps) {
  const travelSteps = Math.max(2, steps);
  const raw = [
    { ...from, kind: "start" },
    { ...activation, kind: "activate" },
    ...linearDragPath(activation, to, travelSteps).map((point, index) => ({
      ...point,
      kind: index === travelSteps - 1 ? "hover" : "travel",
    })),
  ];
  return raw.map((point, index) => ({ ...point, index }));
}

function linearDragPath(from, to, steps) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    points.push({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      index: i,
    });
  }
  return points;
}

async function performDomPointerDrag(tabId, sourceRef, targetRef, from, to, steps) {
  const attempt = { strategy: "dom_pointer_html5", from, to };
  try {
    const parsedSource = parseFrameRef(sourceRef || "");
    const parsedTarget = parseFrameRef(targetRef || "");
    if (parsedSource.target.frameIds || parsedTarget.target.frameIds) {
      return { ...attempt, ok: false, error: "frame refs not supported by dom pointer strategy" };
    }
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sourceRef, targetRef, from, to, steps) => {
        const source = sourceRef ? window.__piElementMap[sourceRef]?.deref() : document.elementFromPoint(from.x, from.y);
        const target = targetRef ? window.__piElementMap[targetRef]?.deref() : document.elementFromPoint(to.x, to.y);
        if (!source) return { ok: false, error: "source not found" };
        const dataTransfer = new DataTransfer();
        const dispatch = (node, event) => node?.dispatchEvent(event);
        const pointer = (type, point, buttons = 1) => new PointerEvent(type, {
          bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: "mouse",
          isPrimary: true, button: 0, buttons, clientX: point.x, clientY: point.y,
          screenX: window.screenX + point.x, screenY: window.screenY + point.y,
          pageX: point.x + window.scrollX, pageY: point.y + window.scrollY,
        });
        const mouse = (type, point, buttons = 1) => new MouseEvent(type, {
          bubbles: true, cancelable: true, composed: true, button: 0, buttons,
          clientX: point.x, clientY: point.y, screenX: window.screenX + point.x, screenY: window.screenY + point.y,
        });
        const drag = (type, point) => new DragEvent(type, {
          bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y, dataTransfer,
        });
        dispatch(source, pointer("pointerover", from, 0));
        dispatch(source, mouse("mouseover", from, 0));
        dispatch(source, pointer("pointerdown", from, 1));
        dispatch(source, mouse("mousedown", from, 1));
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const distance = Math.hypot(dx, dy) || 1;
        const activation = { x: from.x + (dx / distance) * 12, y: from.y + (dy / distance) * 12 };
        dispatch(source, pointer("pointermove", activation, 1));
        dispatch(source, mouse("mousemove", activation, 1));
        dispatch(source, drag("dragstart", activation));
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const point = { x: activation.x + (to.x - activation.x) * t, y: activation.y + (to.y - activation.y) * t };
          const over = document.elementFromPoint(point.x, point.y) || target || source;
          dispatch(over, pointer("pointermove", point, 1));
          dispatch(over, mouse("mousemove", point, 1));
          const dragOver = drag("dragover", point);
          dragOver.preventDefault();
          dispatch(over, dragOver);
          if (i === steps) {
            const drop = drag("drop", to);
            drop.preventDefault();
            dispatch(over, drop);
          }
        }
        const release = document.elementFromPoint(to.x, to.y) || target || source;
        dispatch(release, pointer("pointerup", to, 0));
        dispatch(release, mouse("mouseup", to, 0));
        dispatch(source, drag("dragend", to));
        return { ok: true };
      },
      args: [parsedSource.refId, parsedTarget.refId, from, to, steps],
    });
    Object.assign(attempt, result[0]?.result || { ok: false, error: "script failed" });
  } catch (e) {
    attempt.ok = false;
    attempt.error = e?.message || String(e);
  }
  await sleep(250);
  return attempt;
}

function activationPoint(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  const activationDistance = Math.min(18, Math.max(10, distance * 0.08));
  return {
    x: from.x + (dx / distance) * activationDistance,
    y: from.y + (dy / distance) * activationDistance,
  };
}

function dragPath(from, to, steps) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    points.push({ x: from.x + (to.x - from.x) * ease, y: from.y + (to.y - from.y) * ease, index: i });
  }
  return points;
}

async function getElementInsertPoint(tabId, refId, position) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (refId, position) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
      el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth;
      if (!visible) {
        return { error: "Element " + refId + " is not visible", code: "element_not_clickable" };
      }
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const x = clamp(rect.left + rect.width / 2, 1, window.innerWidth - 1);
      const y = position === "before"
        ? clamp(rect.top + Math.max(2, Math.min(8, rect.height * 0.18)), 1, window.innerHeight - 1)
        : clamp(rect.bottom - Math.max(2, Math.min(8, rect.height * 0.18)), 1, window.innerHeight - 1);
      return { x: Math.round(x), y: Math.round(y), refId, position };
    },
    args: [refId, position],
  });
  return results[0]?.result || { error: "Script failed" };
}

async function getDragStartPoint(tabId, refId) {
  const parsed = parseFrameRef(refId);
  if (parsed.target.frameIds) return getElementCoords(tabId, refId);
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (refId) => {
      const root = window.__piElementMap[refId]?.deref();
      if (!root) return { error: "Element " + refId + " not found", code: "element_not_found" };
      const isVisibleNode = (node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" &&
          style.visibility !== "hidden" && style.opacity !== "0";
      };
      const selectors = [
        "[data-sortable-handle]",
        "[data-dnd-kit-draggable]",
        "[data-rbd-drag-handle-draggable-id]",
        "[aria-label*='拖']",
        "[aria-label*='drag' i]",
        "[class*='drag' i]",
        "[class*='handle' i]",
        "[draggable='true']",
      ];
      let handle = root;
      let handleKind = "item";
      for (const selector of selectors) {
        if (root.matches?.(selector)) {
          handle = root;
          handleKind = "item";
          break;
        }
        const found = root.querySelector?.(selector);
        if (found && isVisibleNode(found)) {
          handle = found;
          handleKind = "explicit";
          break;
        }
      }
      if (handle === root) {
        const cursorHandle = Array.from(root.querySelectorAll?.("*") || [])
          .find((node) => {
            if (!isVisibleNode(node)) return false;
            const cursor = getComputedStyle(node).cursor;
            return cursor === "grab" || cursor === "grabbing" || cursor === "move";
          });
        if (cursorHandle) {
          handle = cursorHandle;
          handleKind = "explicit";
        }
      }
      handle.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const rect = handle.getBoundingClientRect();
      const x = Math.round(Math.min(window.innerWidth - 1, Math.max(1, rect.left + rect.width / 2)));
      const y = Math.round(Math.min(window.innerHeight - 1, Math.max(1, rect.top + rect.height / 2)));
      return {
        x,
        y,
        refId,
        handle_ref: window.__assignPiRef ? window.__assignPiRef(handle) : refId,
        handle_kind: handleKind,
        rect: {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
    },
    args: [parsed.refId],
  });
  return results[0]?.result || { error: "Script failed" };
}

async function getViewportMetrics(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight,
        scroll_x: window.scrollX,
        scroll_y: window.scrollY,
        device_pixel_ratio: window.devicePixelRatio || 1,
        page_scale_factor: window.visualViewport?.scale || 1,
        visual_viewport_width: window.visualViewport?.width || window.innerWidth,
        visual_viewport_height: window.visualViewport?.height || window.innerHeight,
        visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
        visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
        url: location.href,
      }),
    });
    return results[0]?.result || {};
  } catch {
    return {};
  }
}

async function hitTestPoint(tabId, x, y) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y) => {
        const node = document.elementFromPoint(x, y);
        const control = node?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble");
        const actionableSelector = [
          "button",
          "a",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='menuitem']",
          "[role='menuitemcheckbox']",
          "[role='menuitemradio']",
          "[role='option']",
          "[onclick]",
          "[tabindex]",
          "[draggable='true']",
          "[data-dnd-kit-draggable]",
          "[data-sortable-handle]",
        ].join(",");
        const clickable = node?.closest?.(actionableSelector);
        const clean = (value, limit = 120) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
        const directText = (el) => {
          if (!el) return "";
          const childText = Array.from(el.children || [])
            .map((child) => child.innerText || child.textContent || "")
            .join(" ");
          return clean((el.innerText || el.textContent || "").replace(childText, " "));
        };
        const isActionable = (el) => Boolean(el?.matches?.(actionableSelector));
        const isLargeContainer = (rect) => {
          const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
          const area = rect.width * rect.height;
          return area > viewportArea * 0.18 || rect.width > window.innerWidth * 0.55 || rect.height > window.innerHeight * 0.45;
        };
        const describe = (el) => {
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          const ariaLabel = el.getAttribute?.("aria-label") || "";
          const title = el.getAttribute?.("title") || "";
          return {
            tag: el.tagName?.toLowerCase() || "",
            role: el.getAttribute?.("role") || "",
            text: clean(el.innerText || el.textContent || ariaLabel || title),
            direct_text: directText(el),
            aria_label: clean(ariaLabel),
            title: clean(title),
            ref: window.__assignPiRef ? window.__assignPiRef(el) : "",
            rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
            rect_area: Math.round(rect.width * rect.height),
            is_actionable: isActionable(el),
            is_large_container: isLargeContainer(rect),
          };
        };
        return {
          x,
          y,
          code: control ? "blade_control_overlay" : "ok",
          hit: describe(node),
          clickable: describe(clickable),
        };
      },
      args: [x, y],
    });
    return results[0]?.result || { code: "no_result" };
  } catch (e) {
    return { code: "hit_test_failed", error: e?.message || String(e) };
  }
}

function validateCoordinateClickTarget(hitTest, expected_text) {
  const expectedText = String(expected_text || "").replace(/\s+/g, " ").trim();
  if (!expectedText) return null;
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const matches = (value) => {
    const text = normalize(value);
    return text && (text.includes(expectedText) || expectedText.includes(text));
  };
  const clickableCandidates = [
    hitTest?.clickable?.aria_label,
    hitTest?.clickable?.title,
    hitTest?.clickable?.direct_text,
    hitTest?.clickable?.text,
    hitTest?.clickable?.role,
  ];
  if (hitTest?.clickable?.is_actionable && clickableCandidates.some(matches)) {
    return null;
  }
  const hitCandidates = [
    hitTest?.hit?.aria_label,
    hitTest?.hit?.title,
    hitTest?.hit?.direct_text,
    hitTest?.hit?.text,
    hitTest?.hit?.role,
  ];
  if (!hitTest?.clickable && hitTest?.hit && !hitTest.hit.is_large_container && hitCandidates.some(matches)) {
    return null;
  }
  if ((hitTest?.clickable?.is_large_container || hitTest?.hit?.is_large_container) && [...clickableCandidates, ...hitCandidates].some(matches)) {
    return {
      error: `坐标点击命中了包含 "${expectedText}" 的大容器，无法确认具体目标，已取消点击。请重新 read、使用 ref，或重新换算截图坐标。`,
      code: "coordinate_target_ambiguous",
      expected_text: expectedText,
      hit: hitTest?.clickable || hitTest?.hit || null,
      hit_test: hitTest || null,
    };
  }
  const candidates = [...clickableCandidates, ...hitCandidates].map(normalize).filter(Boolean);
  const actual = candidates[0] || "";
  return {
    error: actual
      ? `坐标点击命中 "${actual}"，不符合期望目标 "${expectedText}"，已取消点击。请重新 read 或使用缩放图坐标换算。`
      : `坐标点击没有命中可确认元素，不符合期望目标 "${expectedText}"，已取消点击。请重新 read 或使用缩放图坐标换算。`,
    code: "coordinate_target_mismatch",
    expected_text: expectedText,
    hit: hitTest?.clickable || hitTest?.hit || null,
    hit_test: hitTest || null,
  };
}

async function getDragOrderSignature(tabId, refId) {
  if (!refId) return null;
  try {
    const parsed = parseFrameRef(refId);
    if (parsed.target.frameIds) return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (refId) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return null;
        const container = el.closest?.("[data-sortable],.sortable-list,ol,ul,[aria-label*='排序']") || el.parentElement;
        if (!container) return null;
        const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
        const items = Array.from(container.querySelectorAll(":scope > li,[draggable='true']"))
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
          })
          .map((node) => {
            const clone = node.cloneNode(true);
            clone.querySelectorAll("button").forEach((button) => button.remove());
            return clean(node.getAttribute("aria-label") || clone.textContent || node.textContent).slice(0, 120);
          })
          .filter(Boolean);
        const rect = container.getBoundingClientRect();
        return {
          container_ref: window.__assignPiRef ? window.__assignPiRef(container) : "",
          container_rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
          items,
        };
      },
      args: [parsed.refId],
    });
    return results[0]?.result || null;
  } catch {
    return null;
  }
}

async function getDragOrderSignatureFromPoint(tabId, x, y) {
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return null;
        const container = el.closest?.("[data-sortable],.sortable-list,ol,ul,[aria-label*='排序']") || el.parentElement;
        if (!container) return null;
        const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
        const items = Array.from(container.querySelectorAll(":scope > li,[draggable='true']"))
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
          })
          .map((node) => {
            const clone = node.cloneNode(true);
            clone.querySelectorAll("button").forEach((button) => button.remove());
            return clean(node.getAttribute("aria-label") || clone.textContent || node.textContent).slice(0, 120);
          })
          .filter(Boolean);
        const rect = container.getBoundingClientRect();
        return {
          container_ref: window.__assignPiRef ? window.__assignPiRef(container) : "",
          container_rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
          items,
          source: "point",
        };
      },
      args: [Number(x), Number(y)],
    });
    return results[0]?.result || null;
  } catch {
    return null;
  }
}

function orderChanged(beforeOrder, afterOrder) {
  if (!beforeOrder?.items?.length || !afterOrder?.items?.length) return false;
  return JSON.stringify(beforeOrder.items) !== JSON.stringify(afterOrder.items);
}

async function moveCursorToRef(tabId, refId, fallbackPoint) {
  if (refId) {
    const coords = await getElementCoords(tabId, refId, { allowFileInput: true, visualOnly: true });
    if (!coords.error && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
      await updateCursor(tabId, coords.x, coords.y);
      await sleep(120);
      return coords;
    }
  }
  if (fallbackPoint && Number.isFinite(fallbackPoint.x) && Number.isFinite(fallbackPoint.y)) {
    await updateCursor(tabId, fallbackPoint.x, fallbackPoint.y);
    await sleep(120);
    return fallbackPoint;
  }
  return null;
}

async function moveCursorToUploadTarget(tabId, refId) {
  if (!refId) return null;
  const parsed = parseFrameRef(refId);
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const root = window.__piElementMap[refId]?.deref();
        if (!root) return null;
        const isVisible = (node) => {
          if (!node || !(node instanceof Element)) return false;
          const style = window.getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0" &&
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth;
        };
        const textOf = (node) => String(node?.innerText || node?.textContent || node?.getAttribute?.("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim();
        const input = root.matches?.("input[type='file']") ? root : root.querySelector?.("input[type='file']");
        const candidates = [];
        if (input?.id) {
          const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
          if (label) candidates.push(label);
        }
        candidates.push(
          root.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']"),
          root.closest?.("label"),
          root.parentElement,
          ...Array.from((root.closest?.(".ant-upload-wrapper,.el-upload,[class*='upload']") || root.parentElement || document.body)
            .querySelectorAll?.("button,[role='button'],label,.ant-upload,.el-upload,[class*='upload']") || [])
        );
        const target = candidates
          .filter((node, index, arr) => node && arr.indexOf(node) === index)
          .find((node) => isVisible(node) && /上传|附件|选择文件|选择附件|upload|file/i.test(textOf(node) + " " + String(node.className || ""))) ||
          candidates.find(isVisible);
        if (!target) return null;
        target.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
        const rect = target.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          label: textOf(target),
        };
      },
      args: [parsed.refId],
    });
    const point = result?.[0]?.result;
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      await updateCursor(tabId, point.x, point.y);
      await sleep(120);
      return point;
    }
  } catch {}
  return moveCursorToRef(tabId, refId);
}

async function moveCursorToFocusedElement(tabId) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      },
    });
    const point = result?.[0]?.result;
    if (point) await moveCursorToRef(tabId, "", point);
  } catch {}
}

async function dispatchHtml5DragEvent(tabId, fromRef, toRef, type, point, toPoint) {
  if (!fromRef && !toRef) return;
  try {
    const fromParsed = parseFrameRef(fromRef || "");
    const toParsed = parseFrameRef(toRef || "");
    if (fromParsed.target.frameIds || toParsed.target.frameIds) return;
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (fromRef, toRef, type, point, toPoint) => {
        const source = fromRef ? window.__piElementMap[fromRef]?.deref() : null;
        const target = toRef ? window.__piElementMap[toRef]?.deref() : document.elementFromPoint(toPoint.x, toPoint.y);
        const node = type === "dragstart" ? source : (target || source);
        if (!node) return;
        const dataTransfer = new DataTransfer();
        const init = {
          bubbles: true,
          cancelable: true,
          clientX: point.x,
          clientY: point.y,
          dataTransfer,
        };
        node.dispatchEvent(new DragEvent(type, init));
      },
      args: [fromParsed.refId, toParsed.refId, type, point, toPoint],
    });
  } catch {}
}

async function executeUpload(tabId, args) {
  const refId = args.ref_id || args.refId || args.ref;
  if (!refId) return { error: "upload requires ref_id", code: "element_not_found" };
  const pathCheck = isSafeUploadPath(args.path);
  if (!pathCheck.ok) return pathCheck;
  const visualTarget = await moveCursorToUploadTarget(tabId, refId);

  const parsed = parseFrameRef(refId);
  const targetResult = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId) => {
      const root = window.__piElementMap[refId]?.deref();
      if (!root) return { error: "Element " + refId + " not found", code: "element_not_found" };
      const input = root.matches?.("input[type='file']") ? root : root.querySelector?.("input[type='file']");
      if (!input) return { error: "目标不是 input[type=file]，无法安全上传文件", code: "not_file_input" };
      if (input.disabled || input.getAttribute("aria-disabled") === "true") {
        return { error: "文件输入控件已禁用", code: "permission_denied" };
      }
      input.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
      input.setAttribute("data-blade-upload-target", "true");
      return { ok: true };
    },
    args: [parsed.refId],
  });
  const target = targetResult[0]?.result;
  if (target?.error) return target;

  const doc = await cdp(tabId, "DOM.getDocument", { depth: -1, pierce: true });
  const node = await cdp(tabId, "DOM.querySelector", {
    nodeId: doc.root.nodeId,
    selector: 'input[type="file"][data-blade-upload-target="true"]',
  });
  if (!node?.nodeId) return { error: "无法定位文件输入控件", code: "not_file_input" };
  try {
    await cdp(tabId, "DOM.setFileInputFiles", {
      nodeId: node.nodeId,
      files: [pathCheck.path],
    });
  } catch (e) {
    const message = e?.message || String(e);
    const code = /not.?found|no such file|cannot find|does not exist/i.test(message)
      ? "file_not_found"
      : "permission_denied";
    return { error: "文件上传失败：" + message, code };
  } finally {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, ...parsed.target },
        func: () => document.querySelectorAll('input[type="file"][data-blade-upload-target="true"]').forEach((node) => node.removeAttribute("data-blade-upload-target")),
      });
    } catch {}
  }

  const verify = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: async (refId, expectedPath) => {
      const root = window.__piElementMap[refId]?.deref();
      const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
      const probeFile = (file) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ readable: true });
        reader.onerror = () => resolve({ readable: false, error: reader.error?.message || "read failed" });
        reader.readAsArrayBuffer(file.slice(0, Math.min(file.size, 1)));
      });
      const fileList = Array.from(input?.files || []);
      const probes = await Promise.all(fileList.map(probeFile));
      const files = fileList.map((file, index) => ({
        name: file.name,
        size: file.size,
        type: file.type,
        readable: probes[index]?.readable !== false,
        read_error: probes[index]?.error || "",
      }));
      const expectedName = String(expectedPath || "").split(/[\\/]/).filter(Boolean).pop() || "";
      return { files, expectedName };
    },
    args: [parsed.refId, pathCheck.path],
  });
  const uploadResult = verify[0]?.result || {};
  const uploaded = uploadResult.files || [];
  if (uploaded.length === 0) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: "文件上传失败：浏览器没有接收到任何文件。请确认该路径在浏览器宿主机上存在且可读。",
      code: "file_not_found",
    };
  }
  const unreadable = uploaded.find((file) => file.readable === false);
  if (unreadable) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: `文件上传失败：浏览器无法读取 ${unreadable.name}。${unreadable.read_error || "请确认该路径在浏览器宿主机上存在且可读。"}`,
      code: "file_not_found",
    };
  }
  if (uploadResult.expectedName && !uploaded.some((file) => file.name === uploadResult.expectedName)) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: `文件上传失败：浏览器接收到的文件与请求路径不一致，期望 ${uploadResult.expectedName}，实际 ${uploaded.map((file) => file.name).join(", ")}`,
      code: "upload_failed",
    };
  }
  await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId) => {
      const root = window.__piElementMap[refId]?.deref();
      const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    },
    args: [parsed.refId],
  });
  return {
    success: true,
    method: "file_input_upload",
    uploaded,
    visual_target: visualTarget || undefined,
  };
}

async function clearUploadedInput(tabId, parsed) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const root = window.__piElementMap[refId]?.deref();
        const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
        if (input) {
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
        window.dispatchEvent(new CustomEvent("blade-upload-clear", {
          detail: { refId, reason: "upload_failed" },
        }));
      },
      args: [parsed.refId],
    });
  } catch {}
}

async function executeSelect(tabId, args) {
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
      await sleep(250);

      const controlledIds = [
        ...(el.getAttribute("aria-controls") || "").split(/\s+/),
        ...(el.getAttribute("aria-owns") || "").split(/\s+/),
      ].filter(Boolean);
      const roots = controlledIds
        .map((id) => document.getElementById(id))
        .filter(Boolean);
      if (roots.length === 0) roots.push(document.body);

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
      const seen = new Set();
      const nodes = [];
      for (const root of roots) {
        for (const node of Array.from(root.querySelectorAll(selectors))) {
          if (seen.has(node) || !isVisible(node)) continue;
          seen.add(node);
          nodes.push(node);
        }
      }
      const disabledOptionRoot = (node) => node.closest?.([
        "[disabled]",
        "[aria-disabled='true']",
        ".ant-select-item-option-disabled",
        ".rc-select-item-option-disabled",
        ".el-select-dropdown__item.is-disabled",
        ".select__option--is-disabled",
        "[data-disabled='true']",
      ].join(","));
      const items = nodes.map((node, index) => ({
        node,
        index,
        text: optionLabel(node),
        value: optionValue(node),
        disabled: node.getAttribute("aria-disabled") === "true" || node.hasAttribute("disabled") || Boolean(disabledOptionRoot(node)),
      })).filter((item) => item.text || item.value);

      const match = matchOption(items);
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

async function executeFill(tabId, args) {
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

async function executeChoose(tabId, args) {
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

async function executeType(tabId, args) {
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

async function executeKey(tabId, args) {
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
  await sleep(300);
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
    const parsed = parseFrameRef(args.ref_id);
    await moveCursorToRef(tabId, args.ref_id);
    const result = await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        return { success: true };
      },
      args: [parsed.refId],
    });
    const res = result?.[0]?.result;
    if (res?.error) return res;
  } else {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (dx, dy) => window.scrollBy({ left: dx || 0, top: dy || 0, behavior: "smooth" }),
      args: [args.x || 0, args.y || args.pixels || 300],
    });
  }
  return { success: true };
}

async function getElementCoords(tabId, refId, options = {}) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (refId, options) => {
      const el = window.__piElementMap[refId]?.deref();
      if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
      if (el.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor")) {
        return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
      }
      const fileInput = el.matches?.("input[type='file']")
        ? el
        : el.querySelector?.("input[type='file']");
      if (!options.allowFileInput && fileInput) {
        return {
          error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
          code: "native_dialog_not_supported",
        };
      }
      if (el.tagName?.toLowerCase() === "label") {
        const target = el.ownerDocument.getElementById(el.getAttribute("for") || "");
        if (!options.allowFileInput && target?.matches?.("input[type='file']")) {
          return {
            error: "该目标会打开系统原生文件选择框，browser-control 不支持点击上传按钮；请使用 upload --ref <file-input-ref> --path <path>",
            code: "native_dialog_not_supported",
          };
        }
      }
      const looksLikeUploadTrigger = (node) => {
        const text = (node.innerText || node.textContent || node.getAttribute?.("aria-label") || "")
          .replace(/\s+/g, " ")
          .trim();
        const cls = String(node.className || "");
        const uploadRoot = node.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']");
        const hasFileInput = Boolean(node.matches?.("input[type='file']") || node.querySelector?.("input[type='file']"));
        const uploadText = /上传|附件|选择文件|选择附件|upload|file/i.test(text);
        return Boolean(hasFileInput || uploadText || (uploadRoot && uploadText) || (/upload/i.test(cls) && uploadText));
      };
      if (!options.allowFileInput && !el.matches?.("input[type='file']") && looksLikeUploadTrigger(el)) {
        const uploadRoot = el.closest?.(".ant-upload,.ant-upload-wrapper,.el-upload,[class*='upload']") || el.parentElement;
        const nearbyInput = uploadRoot?.querySelector?.("input[type='file']") ||
          el.parentElement?.querySelector?.("input[type='file']");
        return {
          error: nearbyInput
            ? "该目标会打开系统原生文件选择框；请先 read 获取 upload_summary 的 file_input ref，再使用 upload --ref <file-input-ref> --path <path>"
            : "该目标看起来是上传触发按钮，但当前页面没有暴露可自动设置的 input[type=file]；不要点击系统文件框",
          code: "native_dialog_not_supported",
        };
      }

      el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth;
      if (!visible) {
        return {
          error: "Element " + refId + " is not visible or clickable. The ref may be stale; run read again.",
          code: "element_not_clickable",
        };
      }
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const left = clamp(rect.left, 1, window.innerWidth - 1);
      const right = clamp(rect.right, 1, window.innerWidth - 1);
      const top = clamp(rect.top, 1, window.innerHeight - 1);
      const bottom = clamp(rect.bottom, 1, window.innerHeight - 1);
      const xs = [0.5, 0.25, 0.75].map((p) => clamp(left + (right - left) * p, 1, window.innerWidth - 1));
      const ys = [0.5, 0.25, 0.75].map((p) => clamp(top + (bottom - top) * p, 1, window.innerHeight - 1));
      let hitControl = false;
      for (const y of ys) {
        for (const x of xs) {
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble")) {
            hitControl = true;
            continue;
          }
          if (hit && (hit === el || el.contains(hit) || hit.contains(el))) {
            return { x: Math.round(x), y: Math.round(y) };
          }
        }
      }

      return {
        error: hitControl
          ? "Element " + refId + " is obscured by browser-control UI. Run read again or retry after scrolling."
          : "Element " + refId + " is covered by another element. Run read again or choose a visible control.",
        code: hitControl ? "element_obscured_by_control_ui" : "element_not_clickable",
        suspected_control_overlay_misclick: hitControl || undefined,
      };
    },
    args: [refId, options],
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
    case "intent": return executeIntent(tabId, args);
    case "read_page": return executeReadPage(tabId, args);
    case "click": return executeClick(tabId, args);
    case "drag": return executeDrag(tabId, args);
    case "select": return executeSelect(tabId, args);
    case "fill": return executeFill(tabId, args);
    case "upload": return executeUpload(tabId, args);
    case "choose": return executeChoose(tabId, args);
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
