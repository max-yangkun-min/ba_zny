import { useEffect, useState, type ReactNode } from 'react';
import { dataClient } from './data-client';

export const isAdmin = () => dataClient.authStore.record?.role === 'admin';
export function clearPrivateStorage() {
  for (const storage of [localStorage, sessionStorage]) {
    for (const key of Object.keys(storage)) {
      if (key.startsWith('gap-up.') || key.startsWith('blade-sdk') || key.includes('session') || key.startsWith('blade-app:')) {
        // 服务地址不是用户私有信息；保留部署配置。
        if (!key.endsWith(':ba-url')) storage.removeItem(key);
      }
    }
  }
}
let leaving = false;
export async function logout() {
  if (leaving) return;
  leaving = true;
  try { await dataClient.send('/api/auth/logout', {method:'POST'}); } catch { /* Clear local identity even if disconnected. */ }
  clearPrivateStorage();
  dataClient.authStore.clear();
  // 完整重载销毁所有模块级分析缓存、订阅、在途任务及AI面板。
  window.location.replace('/');
}
export function installGatewayAuth() {
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/gap-up/')) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    // 双头注入：Authorization 为主；X-Gapup-Auth 为备用（平台域名网关若改写
    // Authorization，应用网关仍可从备用头取得用户身份，避免登录后全部 401）。
    if (dataClient.authStore.token) {
      headers.set('Authorization', dataClient.authStore.token);
      headers.set('X-Gapup-Auth', dataClient.authStore.token);
    } else {
      headers.delete('Authorization');
      headers.delete('X-Gapup-Auth');
    }
    const response = await original(input, { ...init, headers });
    if (response.status === 401 && dataClient.authStore.token) logout();
    if (url.pathname === '/api/gap-up/pool-analyze') window.dispatchEvent(new Event('quota-refresh'));
    return response;
  };
}
export function AuthGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [required, setRequired] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [secret, setSecret] = useState('');
  const [checked, setChecked] = useState(false);
  async function check() {
    setError(''); setChecked(false);
    try {
      const status = await dataClient.send('/api/app/bootstrap-status', { method: 'GET' });
      setRequired(!!status.required);
      if (dataClient.authStore.isValid) {
        try { const auth = await dataClient.collection('users').authRefresh(); if (auth.record.disabled) throw new Error('账号已禁用'); setReady(true); }
        catch { dataClient.authStore.clear(); clearPrivateStorage(); }
      } else { dataClient.authStore.clear(); clearPrivateStorage(); }
      setChecked(true);
    } catch (e: any) { setError('无法验证登录状态：' + e.message); }
  }
  useEffect(() => { void check(); }, []);
  useEffect(() => {
    if (!ready) return;
    const timer = window.setInterval(() => { dataClient.collection('users').authRefresh().catch(logout); }, 60000);
    const identity = dataClient.authStore.record?.id;
    const unsub = dataClient.authStore.onChange(() => { if (!dataClient.authStore.isValid || dataClient.authStore.record?.id !== identity) logout(); });
    return () => { clearInterval(timer); unsub(); };
  }, [ready]);
  if (ready) return <>{children}</>;
  return <div className="min-h-screen bg-white flex items-center justify-center p-5"><form className="card p-7 w-full max-w-md space-y-5" onSubmit={async e => {
    e.preventDefault(); setError(''); setBusy(true);
    try {
      if (required) {
        if (password.length < 12 || password !== confirmation) throw new Error('密码至少12位，且两次输入必须一致');
        await dataClient.send('/api/app/bootstrap', { method: 'POST', body: { secret, username: username.trim(), password } });
        setSecret(''); setRequired(false);
      }
      clearPrivateStorage();
      await dataClient.collection('users').authWithPassword(username.trim(), password);
      window.location.replace('/');
    } catch (e: any) { setError(e.message || '登录失败，请检查账号信息'); }
    finally { setBusy(false); }
  }}>
    <div className="border-l-4 border-brand pl-4"><h1 className="text-2xl font-semibold">一路长红</h1><p className="text-sm text-ink-500 mt-2">{required ? '首次管理员 · 安全初始化' : '登录策略工作台'}</p></div>
    {!checked ? <><p role="alert">{error || '正在验证系统状态…'}</p>{error && <button type="button" className="btn-line" onClick={check}>重试</button>}</> : <>
      {required && <label className="block text-sm">一次性初始化凭证<input className="input mt-2" type="password" autoComplete="off" required value={secret} onChange={e => setSecret(e.target.value)} /><span className="text-xs text-ink-500">由系统维护人员私下提供，完成后失效。</span></label>}
      <label className="block text-sm">用户名<input className="input mt-2" autoComplete="username" required value={username} onChange={e => setUsername(e.target.value)} /></label>
      <label className="block text-sm">{required ? '自行设置密码（至少12位）' : '密码'}<input className="input mt-2" type="password" minLength={required ? 12 : undefined} autoComplete={required ? 'new-password' : 'current-password'} required value={password} onChange={e => setPassword(e.target.value)} /></label>
      {required && <label className="block text-sm">确认密码<input className="input mt-2" type="password" autoComplete="new-password" required value={confirmation} onChange={e => setConfirmation(e.target.value)} /></label>}
      {error && <p role="alert" className="text-brand text-sm">{error}</p>}
      <button className="btn-primary w-full" disabled={busy}>{busy ? '请稍候…' : required ? '创建管理员并登录' : '登录'}</button>
      <p className="text-xs text-ink-500">不开放注册，请联系管理员创建账号或重置密码。</p>
    </>}
  </form></div>;
}
export function QuotaNotice() {
  const [quota, setQuota] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const load = async () => {
      try { const r = await fetch('/api/gap-up/quota'); const data = await r.json(); if (!r.ok) throw new Error(data.error || '额度读取失败'); if (active) { setQuota(data); setError(''); } }
      catch (e: any) { if (active) setError(e.message); }
    };
    void load(); window.addEventListener('quota-refresh', load);
    const timer = setInterval(load, 60000);
    return () => { active = false; clearInterval(timer); window.removeEventListener('quota-refresh', load); };
  }, []);
  return <div className="card px-5 py-3 text-sm mb-5" role="status"><strong>{error ? `额度暂不可用：${error}` : quota ? `今日推荐剩余 ${quota.remaining} / ${quota.daily_limit} 次` : '正在读取今日额度…'}</strong>{quota && <span className="ml-3 text-ink-500">已用 {quota.used} · 执行中 {quota.pending} · {quota.date}</span>}<p className="text-xs text-ink-500 mt-2">北京时间每日重置。规则结果成功生成扣次（缓存结果也计次）；AI 解读失败不扣额外次数。额度由服务端核验。</p></div>;
}
