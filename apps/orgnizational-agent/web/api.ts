import { createTRPCClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../server/router';
import type { Member } from '../server/store';

export const api = createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url: '/api/trpc' })],
});

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const method = options.method?.toUpperCase();
  // Fastify rejects POST without a JSON Content-Type, and an empty JSON body
  // is also invalid. Empty POSTs are JSON no-op requests here.
  const requestBody = options.body ?? (method === 'POST' ? '{}' : undefined);
  const response = await fetch(path, {
    ...options,
    body: requestBody,
    headers: requestBody === undefined ? options.headers : { 'Content-Type': 'application/json', ...options.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((body as { error?: string }).error ?? '请求未完成，请重试');
  return body as T;
}

interface AuthStart {
  url: string;
  state: string;
  origin: string;
}

/** 打开 BA 授权页，拿回一次性 code，交给本服务换成会话。 */
export async function login(): Promise<Member> {
  const popup = window.open('about:blank', 'oa-login', 'popup=yes,width=500,height=700');
  if (!popup) throw new Error('请允许打开登录窗口后重试');
  try {
    const auth = await request<AuthStart>('/api/auth/start', { method: 'POST' });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        error ? reject(error) : resolve();
      };
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== auth.origin || event.source !== popup) return;
        const data = event.data as { type?: string; state?: string; status?: string; code?: string };
        if (data?.type !== 'blade-agent:sdk-auth' || data.state !== auth.state) return;
        if (data.status !== 'success' || !data.code) {
          finish(new Error(data.status === 'denied' ? '你取消了登录' : '登录未完成，请重试'));
          return;
        }
        void request<{ user: Member }>('/api/auth/complete', {
          method: 'POST',
          body: JSON.stringify({ state: auth.state, code: data.code }),
        }).then(result => {
          popup.close();
          finish();
          return result;
        }).catch(error => finish(error instanceof Error ? error : new Error('登录未完成')));
      };
      window.addEventListener('message', onMessage);
      let closedSince: number | null = null;
      const watcher = window.setInterval(() => {
        if (popup.closed && !settled) {
          closedSince ??= Date.now();
          if (Date.now() - closedSince > 800) finish(new Error('登录窗口已关闭'));
        }
      }, 300);
      const timeout = window.setTimeout(() => finish(new Error('登录超时，请重试')), 300_000);
      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        window.clearInterval(watcher);
        window.clearTimeout(timeout);
      };
      popup.location.replace(auth.url);
    });
    const me = await request<{ user: Member }>('/api/auth/me');
    return me.user;
  } catch (error) {
    if (!popup.closed) popup.close();
    throw error;
  }
}

export async function logout(): Promise<void> {
  await request('/api/auth/logout', { method: 'POST' });
}
