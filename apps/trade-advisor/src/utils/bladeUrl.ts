export const DEFAULT_BA_URL = "https://agent.bladeai.com.cn";
export const BA_URL_STORAGE_KEY = "blade-app:trade-advisor:ba-url";
export function normalizeBaUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("服务地址只支持 HTTP 或 HTTPS");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("请填写 Blade Agent Server 根地址，不要包含凭据、路径、参数或锚点");
  }
  if (url.hostname === "host.docker.internal") {
    throw new Error("host.docker.internal 只有沙盒内部可访问，请填写浏览器可访问的地址");
  }
  return url.origin;
}

export function loadBaUrl(): { value: string; error: string } {
  let fallback = "";
  try {
    fallback = DEFAULT_BA_URL ? normalizeBaUrl(DEFAULT_BA_URL) : "";
  } catch {
    // 注入值缺失或无效时保持可渲染，由用户在设置里填写
  }
  let saved: string | null = null;
  let storageError = "";
  try {
    saved = localStorage.getItem(BA_URL_STORAGE_KEY);
  } catch {
    storageError = fallback ? "浏览器存储不可用，当前使用默认地址" : "浏览器存储不可用，请填写服务地址";
  }
  if (!saved) {
    return fallback
      ? { value: fallback, error: storageError }
      : { value: "", error: storageError || "Blade Agent 服务地址未配置" };
  }
  try {
    const value = normalizeBaUrl(saved);
    if (new URL(value).hostname === "beta.bladeai.com.cn") {
      try { localStorage.setItem(BA_URL_STORAGE_KEY, DEFAULT_BA_URL); } catch { /* 默认地址仍可使用 */ }
      return { value: DEFAULT_BA_URL, error: "" };
    }
    return { value, error: "" };
  } catch {
    return {
      value: fallback,
      error: fallback
        ? "已忽略无效的已保存地址，请重新保存或恢复默认"
        : "已保存的地址无效，请重新填写或恢复默认",
    };
  }
}

