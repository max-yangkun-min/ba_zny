// 登录/鉴权的无状态助手：配置读取、URL 拼装、token 规范化与持久化、OAuth 弹窗。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 注意：高层编排（loginWithBA/refreshAuth/logoutFromBA）依赖 connection/binding/sidepanel，
// 属编排层，暂留 background.js，不在本模块。
import { DEFAULT_BA_URL } from "../../config.js";

/** 规整服务器地址，去掉尾部斜杠，用于等值比较。 */
export function normServerUrl(url) {
  return (url || "").replace(/\/+$/, "");
}

/** 读取本地配置；补齐 clientId、serverUrl，并把 auth.accessToken 兜底成 apiKey。
 * 校验登录身份与连接服务器是否匹配：auth 必须由当前连接的服务器（authServerUrl）签发，
 * 否则视为过期会话直接清除，避免出现"连接地址是 A、账号是 B"的错位。 */
export async function getConfig() {
  const data = await chrome.storage.local.get(["serverUrl", "apiKey", "clientId", "auth", "authServerUrl"]);
  if (!data.clientId) {
    data.clientId = "ext_" + crypto.randomUUID();
    await chrome.storage.local.set({ clientId: data.clientId });
  }
  data.serverUrl = data.serverUrl || DEFAULT_BA_URL;
  if (
    data.auth &&
    (!data.authServerUrl || normServerUrl(data.authServerUrl) !== normServerUrl(data.serverUrl))
  ) {
    const staleOauthToken = data.auth.accessToken;
    const keysToRemove = ["auth", "authServerUrl"];
    if (!data.apiKey || data.apiKey === staleOauthToken) {
      keysToRemove.push("apiKey");
      delete data.apiKey;
    }
    await chrome.storage.local.remove(keysToRemove);
    delete data.auth;
    delete data.authServerUrl;
  }
  if (!data.apiKey && data.auth?.accessToken) {
    data.apiKey = data.auth.accessToken;
  }
  return data;
}

/** 以 serverUrl 为基址拼接 path，清空 query/hash。 */
export function apiUrl(serverUrl, path) {
  const url = new URL(serverUrl);
  url.pathname = url.pathname.replace(/\/$/, "") + path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** 过期时间戳（毫秒）。 */
export function authExpiresAt(expiresInSeconds) {
  return Date.now() + Number(expiresInSeconds || 0) * 1000;
}

/** 把服务端授权响应规范化为内部 auth 结构。 */
export function normalizeAuthPayload(payload) {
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

/** 校验并持久化 auth（含 apiKey 兜底）。serverUrl 为签发该 auth 的服务器，
 * 一并记下（authServerUrl）供 getConfig 校验身份与连接地址是否匹配。 */
export async function saveAuth(payload, serverUrl) {
  const auth = normalizeAuthPayload(payload);
  if (!auth.accessToken || !auth.refreshToken) {
    throw new Error("Blade Agent 授权结果缺少 token");
  }
  const data = { auth, apiKey: auth.accessToken };
  if (serverUrl) {
    data.authServerUrl = normServerUrl(serverUrl);
  }
  await chrome.storage.local.set(data);
  return auth;
}

/** 包装 chrome.identity.launchWebAuthFlow 为 Promise。 */
export function launchWebAuthFlow(details) {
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
