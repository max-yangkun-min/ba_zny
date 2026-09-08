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

/** 区分临时鉴权过载与凭据失效；429 绝不能触发本地登录态清理。 */
export function authRefreshFailure(response) {
  if (response?.status === 429) {
    const raw = response.headers?.get?.("Retry-After");
    const parsed = Number(raw);
    const retryAfterSeconds = raw != null && String(raw).trim() !== "" && Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : 1;
    const error = authRefreshBusyError(retryAfterSeconds);
    return { clearCredentials: false, error };
  }
  return {
    clearCredentials: true,
    error: new Error("Bot 登录已失效，请重新登录"),
  };
}

export function authRefreshBusyError(retryAfterSeconds) {
  const seconds = Number.isFinite(Number(retryAfterSeconds)) && Number(retryAfterSeconds) >= 0
    ? Number(retryAfterSeconds)
    : 1;
  const error = new Error(`Blade Agent 登录服务繁忙，请在 ${Math.ceil(seconds)} 秒后重试`);
  error.name = "AuthRefreshBusyError";
  error.retryAfterSeconds = seconds;
  return error;
}

export function authRefreshSupersededError() {
  const error = new Error("登录状态已变化，已取消旧的刷新请求");
  error.name = "AuthRefreshSupersededError";
  return error;
}

/** 合并并发refresh，并在服务端Retry-After窗口内阻止再次请求。 */
export class AuthRefreshCoordinator {
  #inFlight = null;
  #retry = null;
  #generation = 0;

  invalidate() {
    this.#generation += 1;
    this.#retry = null;
    this.#inFlight?.controller.abort();
    this.#inFlight = null;
  }

  async run(key, refresh) {
    if (this.#inFlight?.key === key) return this.#inFlight.promise;
    if (this.#inFlight) this.invalidate();
    const remainingMs = (this.#retry?.key === key ? this.#retry.notBefore : 0) - Date.now();
    if (remainingMs > 0) throw authRefreshBusyError(remainingMs / 1000);

    const generation = this.#generation;
    const controller = new AbortController();
    const isCurrent = () => generation === this.#generation && !controller.signal.aborted;
    const promise = Promise.resolve().then(() => refresh({ signal: controller.signal, isCurrent }));
    this.#inFlight = { key, promise, controller, generation };
    try {
      const result = await promise;
      if (!isCurrent()) throw authRefreshSupersededError();
      if (this.#retry?.key === key) this.#retry = null;
      return result;
    } catch (error) {
      if (!isCurrent()) {
        throw authRefreshSupersededError();
      } else if (error?.name === "AuthRefreshBusyError") {
        this.#retry = {
          key,
          notBefore: Date.now() + Number(error.retryAfterSeconds || 1) * 1000,
        };
      } else {
        if (this.#retry?.key === key) this.#retry = null;
      }
      throw error;
    } finally {
      if (this.#inFlight?.promise === promise) this.#inFlight = null;
    }
  }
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
