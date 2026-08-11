// src/bg/auth.js 的行为锁定测试（background.js 模块化重构安全网）。
// 运行：node browser-extension/tests/bg-auth.test.mjs
import assert from "node:assert/strict";

// --- chrome mock ---
let store = {};
let webAuthResult = { redirectUrl: "https://x/#code=abc", error: null };
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const k of keys) if (k in store) out[k] = store[k];
        return out;
      },
      set: async (obj) => {
        Object.assign(store, obj);
      },
      remove: async (keys) => {
        for (const k of keys) delete store[k];
      },
    },
  },
  identity: {
    launchWebAuthFlow: (_details, cb) => cb(webAuthResult.redirectUrl),
  },
  runtime: { lastError: null },
};

const { getConfig, apiUrl, authExpiresAt, normalizeAuthPayload, saveAuth, launchWebAuthFlow } =
  await import("../src/bg/auth.js");

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("apiUrl 拼接 path 并清空 query/hash", () => {
  assert.equal(apiUrl("https://ba.test/", "/api/x"), "https://ba.test/api/x");
  assert.equal(apiUrl("https://ba.test/base/?q=1#h", "/api/x"), "https://ba.test/base/api/x");
});

await check("authExpiresAt = now + 秒*1000（近似）", () => {
  const before = Date.now();
  const got = authExpiresAt(60);
  assert.ok(got >= before + 60000 && got <= Date.now() + 60000 + 50);
  // undefined/0 视为 0 秒，约等于 now
  assert.ok(Math.abs(authExpiresAt(undefined) - Date.now()) <= 50);
});

await check("normalizeAuthPayload 映射字段", () => {
  const n = normalizeAuthPayload({
    access_token: "a",
    refresh_token: "r",
    expires_in: 10,
    token_type: "Bearer",
    user: { id: "u1" },
  });
  assert.equal(n.accessToken, "a");
  assert.equal(n.refreshToken, "r");
  assert.equal(n.tokenType, "Bearer");
  assert.deepEqual(n.user, { id: "u1" });
});

await check("normalizeAuthPayload 无 user 时从扁平字段构造", () => {
  const n = normalizeAuthPayload({ access_token: "a", refresh_token: "r", user_id: "u2", username: "bob" });
  assert.equal(n.user.id, "u2");
  assert.equal(n.user.username, "bob");
  assert.equal(n.tokenType, "Bearer"); // 缺省
});

await check("saveAuth 持久化并返回 auth", async () => {
  store = {};
  const auth = await saveAuth(
    { access_token: "a", refresh_token: "r", expires_in: 100 },
    "https://ba.test///",
  );
  assert.equal(auth.accessToken, "a");
  assert.equal(store.apiKey, "a");
  assert.equal(store.auth.refreshToken, "r");
  assert.equal(store.authServerUrl, "https://ba.test");
});

await check("saveAuth 缺 token 抛错", async () => {
  await assert.rejects(() => saveAuth({ access_token: "a" }), /缺少 token/);
});

await check("getConfig 补 clientId、默认 serverUrl、兜底 apiKey", async () => {
  store = {};
  const cfg = await getConfig();
  assert.ok(cfg.clientId.startsWith("ext_"));
  assert.ok(cfg.serverUrl); // 有默认值
  assert.ok(store.clientId); // 已持久化

  store = {
    serverUrl: "https://ba.test",
    auth: { accessToken: "tok" },
    authServerUrl: "https://ba.test/",
  };
  const authedCfg = await getConfig();
  assert.equal(authedCfg.apiKey, "tok"); // 从同一服务器的 auth.accessToken 兜底
});

await check("getConfig 保留同一服务器签发的身份", async () => {
  store = {
    serverUrl: "https://ba.test/",
    apiKey: "tok",
    auth: { accessToken: "tok", refreshToken: "refresh" },
    authServerUrl: "https://ba.test",
  };
  const cfg = await getConfig();
  assert.equal(cfg.apiKey, "tok");
  assert.equal(cfg.auth.accessToken, "tok");
  assert.equal(store.authServerUrl, "https://ba.test");
});

await check("getConfig 切换服务器后清除旧身份", async () => {
  store = {
    serverUrl: "https://other.test",
    apiKey: "old-token",
    auth: { accessToken: "old-token", refreshToken: "old-refresh" },
    authServerUrl: "https://ba.test",
  };
  const cfg = await getConfig();
  assert.equal(cfg.apiKey, undefined);
  assert.equal(cfg.auth, undefined);
  assert.equal(store.apiKey, undefined);
  assert.equal(store.auth, undefined);
  assert.equal(store.authServerUrl, undefined);
});

await check("getConfig 切换服务器后保留新输入的手工 API key", async () => {
  store = {
    serverUrl: "https://other.test",
    apiKey: "manual-token",
    auth: { accessToken: "old-oauth-token", refreshToken: "old-refresh" },
    authServerUrl: "https://ba.test",
  };
  const cfg = await getConfig();
  assert.equal(cfg.apiKey, "manual-token");
  assert.equal(cfg.auth, undefined);
  assert.equal(store.apiKey, "manual-token");
  assert.equal(store.auth, undefined);
  assert.equal(store.authServerUrl, undefined);
});

await check("getConfig 清除签发服务器未知的旧 OAuth 身份", async () => {
  store = {
    serverUrl: "https://ba.test",
    apiKey: "legacy-oauth-token",
    auth: { accessToken: "legacy-oauth-token", refreshToken: "legacy-refresh" },
  };
  const cfg = await getConfig();
  assert.equal(cfg.apiKey, undefined);
  assert.equal(cfg.auth, undefined);
  assert.equal(store.apiKey, undefined);
  assert.equal(store.auth, undefined);
});

await check("launchWebAuthFlow 成功返回 redirectUrl", async () => {
  webAuthResult = { redirectUrl: "https://x/#code=abc" };
  chrome.runtime.lastError = null;
  const url = await launchWebAuthFlow({ url: "https://x", interactive: true });
  assert.equal(url, "https://x/#code=abc");
});

await check("launchWebAuthFlow 无 redirectUrl 时拒绝", async () => {
  webAuthResult = { redirectUrl: undefined };
  await assert.rejects(() => launchWebAuthFlow({}), /授权未完成/);
});

console.log(`\nbg-auth: ${passed} 项全部通过`);
