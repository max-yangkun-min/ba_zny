import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface Settings { serverUrl: string; pairedUserId: string | null; paused: boolean; autoConnect: boolean; autoStartConfigured: boolean; autoUpdate: boolean }
export const DEFAULT_SERVER_URL = 'https://pa.preview.bladeai.com.cn';
export const defaults: Settings = { serverUrl: DEFAULT_SERVER_URL, pairedUserId: null, paused: false, autoConnect: true, autoStartConfigured: false, autoUpdate: true };

export function serverOrigin(value: unknown): string {
  if (typeof value !== 'string') throw new Error('请输入 Personal Agent 服务地址');
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入 http 或 https 服务的根地址，不包含账号、路径或参数');
  }
  return url.origin;
}

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return { ...defaults };
  const value = JSON.parse(readFileSync(path, 'utf8'));
  return {
    serverUrl: value.serverUrl ? serverOrigin(value.serverUrl) : defaults.serverUrl,
    pairedUserId: typeof value.pairedUserId === 'string' ? value.pairedUserId : null,
    paused: typeof value.paused === 'boolean' ? value.paused : defaults.paused,
    autoConnect: value.autoConnect !== false,
    autoStartConfigured: value.autoStartConfigured === true,
    autoUpdate: value.autoUpdate !== false,
  };
}

export function writeSettings(path: string, settings: Settings) {
  // Replace atomically; no daemon key or BA access token belongs in this file.
  writeFileSync(`${path}.tmp`, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
