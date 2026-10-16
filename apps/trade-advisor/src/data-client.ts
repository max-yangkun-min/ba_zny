/** This application's business API; BA requests always use BladeClient. */
type RecordData = Record<string, any>;
const KEY = 'trade-advisor:login';
const listeners = new Set<() => void>();
let stored: {token: string; record: RecordData} | null = null;
try { stored = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { /* Login remains available. */ }
const authStore = {
  get token() { return stored?.token || ''; },
  get record() { return stored?.record || null; },
  get isValid() { return !!stored?.token; },
  save(value: {token: string; record: RecordData}) {
    stored = value; sessionStorage.setItem(KEY, JSON.stringify(value)); listeners.forEach(fn => fn());
  },
  clear() { stored = null; sessionStorage.removeItem(KEY); listeners.forEach(fn => fn()); },
  onChange(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
};
async function send(path: string, options: {method?: string; body?: unknown;signal?:AbortSignal} = {}): Promise<any> {
  const response = await fetch(path, {method: options.method || 'GET',signal:options.signal, headers: {
    'Content-Type': 'application/json', ...(authStore.token ? {Authorization: `Bearer ${authStore.token}`} : {}),
  }, ...(options.body !== undefined ? {body: JSON.stringify(options.body)} : {})});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败');
  return result;
}
// Store strategy Markdown directly in SQLite; no file-storage service is needed.
function bodyOf(body: RecordData) {
  const {file: _file, passwordConfirm: _confirm, ...data} = body;
  return data;
}
export const dataClient = {
  authStore, send,
  collection(name: string) {
    const base = `/api/records/${encodeURIComponent(name)}`;
    return {
      getFullList<T = any>(options: {sort?: string; filter?: string; perPage?: number} = {}): Promise<T[]> {
        return send(`${base}?${new URLSearchParams({sort: options.sort || '', filter: options.filter || ''})}`);
      },
      async getList<T = any>(page: number, perPage: number, options: {sort?: string; filter?: string} = {}) {
        const items = await this.getFullList<T>(options);
        return {items: items.slice((page - 1) * perPage, page * perPage), totalItems: items.length};
      },
      create(body: RecordData) { return send(base, {method: 'POST', body: bodyOf(body)}); },
      update(id: string, body: RecordData) { return send(`${base}/${encodeURIComponent(id)}`, {method: 'PATCH', body: bodyOf(body)}); },
      delete(id: string) { return send(`${base}/${encodeURIComponent(id)}`, {method: 'DELETE'}); },
      async authWithPassword(username: string, password: string) {
        const result = await send('/api/auth/login', {method: 'POST', body: {username, password}});
        authStore.save(result); return result;
      },
      async authRefresh() {
        const result = await send('/api/auth/me');
        authStore.save({token: authStore.token, record: result.record}); return result;
      },
    };
  },
};
