// popup：连接配置 + 当前页面 ↔ 会话的指派。

const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const serverUrlInput = document.getElementById("server-url");
const apiKeyInput = document.getElementById("api-key");
const saveBtn = document.getElementById("save-btn");
const configHint = document.getElementById("config-hint");
const bindSection = document.getElementById("bind-section");
const boundInfo = document.getElementById("bound-info");
const bindForm = document.getElementById("bind-form");
const sessionSelect = document.getElementById("session-select");
const bindBtn = document.getElementById("bind-btn");
const unbindBtn = document.getElementById("unbind-btn");
const bindHint = document.getElementById("bind-hint");

let currentTabId = null;
let state = null;

function sendToBackground(message) {
  return chrome.runtime.sendMessage(message);
}

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function renderStatus() {
  statusDot.className = "dot";
  if (state.wsState === "connected") {
    statusDot.classList.add("connected");
    statusText.textContent = `已连接（${state.user}）`;
  } else if (state.wsState === "connecting") {
    statusDot.classList.add("connecting");
    statusText.textContent = "连接中…";
  } else if (state.wsState === "auth_failed") {
    statusText.textContent = "连接失败：API key 无效或已撤销，请重新填写";
  } else {
    statusText.textContent = state.hasApiKey ? "未连接（自动重试中）" : "未配置";
  }
}

async function loadSessions() {
  sessionSelect.innerHTML = "<option>加载中…</option>";
  try {
    const config = await chrome.storage.local.get(["serverUrl", "apiKey"]);
    const base = config.serverUrl.replace(/\/$/, "");
    const resp = await fetch(`${base}/api/sessions?limit=20`, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    sessionSelect.innerHTML = "";
    for (const item of body.items || []) {
      const option = document.createElement("option");
      option.value = item.id;
      const title = (item.intent || "未命名对话").slice(0, 40);
      const when = (item.updated_at || "").slice(0, 16).replace("T", " ");
      option.textContent = when ? `${title}（${when}）` : title;
      sessionSelect.appendChild(option);
    }
    if (!sessionSelect.children.length) {
      sessionSelect.innerHTML = "<option value=''>暂无对话，请先在 Blade 中创建</option>";
    }
  } catch (e) {
    sessionSelect.innerHTML = "<option value=''>对话列表加载失败</option>";
    bindHint.textContent = `加载失败：${e.message}`;
    bindHint.classList.add("error");
  }
}

async function refresh() {
  state = await sendToBackground({ type: "popup:getState" });
  renderStatus();
  serverUrlInput.value = state.serverUrl;
  if (state.hasApiKey) apiKeyInput.placeholder = "已保存（重新填写可更换）";

  const tab = await getCurrentTab();
  currentTabId = tab?.id ?? null;
  const connected = state.wsState === "connected";
  bindSection.hidden = !connected || currentTabId === null;
  if (bindSection.hidden) return;

  const boundSession = state.bindings[currentTabId];
  boundInfo.hidden = !boundSession;
  bindForm.hidden = Boolean(boundSession);
  if (!boundSession) await loadSessions();
}

saveBtn.addEventListener("click", async () => {
  const serverUrl = serverUrlInput.value.trim();
  const apiKey = apiKeyInput.value.trim();
  if (!serverUrl) {
    configHint.textContent = "请填写服务器地址";
    configHint.classList.add("error");
    return;
  }
  if (!apiKey && !state.hasApiKey) {
    configHint.textContent = "请填写 API key";
    configHint.classList.add("error");
    return;
  }
  configHint.textContent = "";
  configHint.classList.remove("error");
  if (apiKey) {
    await sendToBackground({ type: "popup:setConfig", serverUrl, apiKey });
  } else {
    const existing = await chrome.storage.local.get("apiKey");
    await sendToBackground({ type: "popup:setConfig", serverUrl, apiKey: existing.apiKey });
  }
  // 给连接一点时间再刷新状态
  setTimeout(refresh, 800);
});

bindBtn.addEventListener("click", async () => {
  const sessionId = sessionSelect.value;
  if (!sessionId || currentTabId === null) return;
  await sendToBackground({ type: "popup:bindTab", tabId: currentTabId, sessionId });
  await refresh();
});

unbindBtn.addEventListener("click", async () => {
  if (currentTabId === null) return;
  await sendToBackground({ type: "popup:unbindTab", tabId: currentTabId });
  await refresh();
});

refresh();
