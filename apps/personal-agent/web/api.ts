import { createRequestId } from './request-id';
import { desktop } from './Desktop';
import { createTRPCClient, httpBatchLink, httpSubscriptionLink, splitLink } from '@trpc/client';
import { extractErrorDetail } from '@blade-hq/agent-client/internal';
import type { AppRouter } from '../server/router';

let identityGeneration = 0;
let requestAccount: string | undefined;
export function setRequestAccount(id: string) { requestAccount = id; }
export function announceAccountSwitch() {
  try { localStorage.setItem('pa.account-switch',createRequestId()); } catch { /* The request identity check also protects documents without shared storage. */ }
  window.location.reload();
}
const sessionFetch: typeof fetch = async (input, init) => {
  const generation = identityGeneration;
  const expectedAccount = requestAccount;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (expectedAccount) headers.set('X-PA-Account',expectedAccount);
  const response = await fetch(input, {...init,headers});
  const actualAccount = response.headers.get('X-PA-Account');
  if (expectedAccount && actualAccount && expectedAccount !== actualAccount) {
    window.location.reload();
    throw new Error('账号已切换，正在重新打开');
  }
  // A delayed request from before login/logout must not clear the new identity.
  if (response.ok && (input === '/api/auth/complete' || input === '/api/auth/logout' || input === '/api/accounts/switch')) identityGeneration++;
  if (response.ok && input === '/api/auth/logout') requestAccount = undefined;
  if (response.status === 401 && generation === identityGeneration) window.dispatchEvent(new Event('pa:unauthorized'));
  return response;
};
export const api = createTRPCClient<AppRouter>({
  links: [splitLink({ condition: op => op.type === 'subscription', true: httpSubscriptionLink({ url: () => `/api/trpc?account=${encodeURIComponent(requestAccount ?? '')}` }), false: httpBatchLink({ url: '/api/trpc', fetch: sessionFetch }) })],
});

export const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  if (options?.method === 'POST' && options.body === undefined) options = { ...options, headers: { 'Content-Type': 'application/json', ...options.headers }, body: '{}' };
  const response = await sessionFetch(path, options);
  if (response.status === 204) return undefined as T;
  if (!response.ok) {
    const detail = await extractErrorDetail(response, { allowUnlabelledJson: true });
    throw new Error(detail ?? '请求未完成，请重试');
  }
  return await response.json() as T;
}

export function describeError(title: string, error: unknown): string {
  return error instanceof Error && error.message.trim() ? `${title}：${error.message}` : title;
}
export async function login() {
  if (desktop) { await desktop.startLogin(); identityGeneration++; return; }
  const popup = window.open('about:blank', 'personal-agent-login', 'popup=yes,width=500,height=700');
  if (!popup) throw new Error('请允许打开登录窗口后重试');
  try {
    const auth = await request<{ url: string; origin: string; state: string }>('/api/auth/start', { method: 'POST' });
    await new Promise<void>((resolve, reject) => {
      let completed = false; let processing = false;
      const cleanup = () => { window.removeEventListener('message', onMessage); clearInterval(watcher); clearTimeout(timeout); };
      const finish = (error?: Error) => { if (completed) return; completed = true; cleanup(); error ? reject(error) : resolve(); };
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== auth.origin || event.source !== popup || event.data?.type !== 'blade-agent:sdk-auth' || event.data.state !== auth.state || processing) return;
        if (event.data.status !== 'success' || !event.data.code) { finish(new Error(event.data.status === 'denied' ? '你取消了登录' : '登录未完成，请重试')); return; }
        processing = true;
        void request('/api/auth/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: auth.state, code: event.data.code }) }).then(() => { popup.close(); finish(); }).catch(error => finish(error));
      };
      window.addEventListener('message', onMessage);
      let closedSince: number | null = null;
      const watcher = setInterval(() => {
        if (popup.closed && !processing) { closedSince ??= Date.now(); if (Date.now() - closedSince > 800) finish(new Error('登录窗口已关闭')); }
      }, 300);
      const timeout = setTimeout(() => finish(new Error('登录超时，请重试')), 300000);
      popup.location.replace(auth.url);
    });
  } catch (error) { if (!popup.closed) popup.close(); throw error; }
}
