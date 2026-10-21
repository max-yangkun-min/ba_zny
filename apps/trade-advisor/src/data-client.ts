type RecordData = Record<string, any>;
let record:RecordData|null=null;
const listeners=new Set<()=>void>();
const authStore={
  get record(){return record;},get isValid(){return !!record;},
  save(value:{record:RecordData}){record=value.record;listeners.forEach(fn=>fn());},
  clear(){record=null;listeners.forEach(fn=>fn());},
  onChange(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn);};},
};
async function send(path: string, options: {method?: string; body?: unknown;signal?:AbortSignal} = {}): Promise<any> {
  const response = await fetch(path, {method: options.method || 'GET',signal:options.signal, ...(options.body !== undefined ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(options.body)} : {})});
  const result = await response.json();
  if (!response.ok) {
    if(response.status===401&&!path.startsWith('/api/auth/'))window.dispatchEvent(new Event('trade-login-required'));
    throw Object.assign(new Error(result.error||'请求失败'),{status:response.status});
  }
  return result;
}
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

    };
  },
};
