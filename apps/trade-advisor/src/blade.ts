// Blade Agent 唯一客户端模块
//
// 规则（connect-blade-agent-frontend）：
//  - 一个地址只创建一个 BladeClient，其他文件只导入本模块，禁止再 new BladeClient
//  - 默认地址写成完整字面量（生产 HTTPS 地址），不用 location.hostname 推导
//  - 存储 key 带应用自己的稳定 ID，避免同源预览的多个应用互相覆盖
//  - 地址无效 / 未配置时保持页面可渲染，由用户在设置里填写

import { BladeClient } from "@blade-hq/agent-client";

/** 应用稳定 ID：localStorage key 与会话归属都用它 */
export const APP_ID = "trade-advisor";

/** 默认服务地址：Blade Agent 生产服务 */
export { DEFAULT_BA_URL, normalizeBaUrl, loadBaUrl, BA_URL_STORAGE_KEY } from "./utils/bladeUrl";
import { normalizeBaUrl, loadBaUrl, BA_URL_STORAGE_KEY } from "./utils/bladeUrl";


/** 新建对话使用的模型（Blade Agent 没有修改已有会话模型的接口，只能在新建时生效） */
export const FIXED_MODEL = "rr/gpt-6.1-sol";
export const MODEL_STORAGE_KEY = `blade-app:${APP_ID}:model`;
/** 对话面板宽度 */
export const CHAT_WIDTH_KEY = `blade-app:${APP_ID}:chat-width`;

export const { value: baUrl, error: baUrlLoadError } = loadBaUrl();

function clientErrorOf(error: unknown): string {
  return error instanceof Error ? error.message : "Blade Agent 服务地址不可用";
}

/** 唯一客户端；地址缺失或 SDK 拒绝时保持为 null，界面照常渲染 */
export let client: BladeClient | null = null;
let _clientError = baUrlLoadError;

if (baUrl) {
  try {
    client = new BladeClient({ baseUrl: baUrl });
  } catch (error) {
    _clientError = clientErrorOf(error);
  }
}

export const baUrlLoadErrorFinal = _clientError;

export function saveBaUrl(raw: string) {
  localStorage.setItem(BA_URL_STORAGE_KEY, normalizeBaUrl(raw));
  location.reload();
}

export function resetBaUrl() {
  localStorage.removeItem(BA_URL_STORAGE_KEY);
  location.reload();
}

export function loadPreferredModel(): string {
  return FIXED_MODEL;
}

export function savePreferredModel(_model: string) {
  // 应用统一使用固定模型，不接受浏览器偏好覆盖。
}

// 业务引擎（分析/复盘/周度等）通过全局引用复用同一个客户端，避免各自 new
if (typeof window !== "undefined" && client) {
  (window as any).__bladeClient = client;
  (window as any).__bladeReady = true;
}
