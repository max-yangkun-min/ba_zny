import { useEffect, useState } from 'react';
import { dataClient } from '../data-client';
import { isAdmin } from '../security';
import ModalShell from '../components/ModalShell';
export default function UsersPage() {
  const [users, setUsers] = useState<any[]>([]);
  const [defaultLimit,setDefaultLimit]=useState(20);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<any>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<Record<string, { used: number; pending: number }> | null>(null);
  const [usageDate, setUsageDate] = useState('');
  const [usageError, setUsageError] = useState('');
  const loadUsage = async () => {
    try {
      const r = await fetch('/api/quota/usage', { cache: 'no-store' });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || '今日次数读取失败');
      setUsage(data.users); setUsageDate(data.date); setUsageError('');
    } catch (e: any) { setUsage(null); setUsageError(e.message); }
  };
  const usageLabel = (u: any) => {
    if (!usage) return usageError ? '次数暂不可用' : '读取中…';
    const count = usage[u.id] || { used: 0, pending: 0 };
    return `${count.used}/${u.daily_limit}${count.pending ? `（执行中 ${count.pending} 次）` : ''}`;
  };
  const load = async () => { try { setUsers(await dataClient.collection('users').getFullList({ sort: 'username' })); const configuration=await dataClient.send('/api/settings',{method:'GET'});setDefaultLimit(configuration.system?.defaultLimit??20); await loadUsage(); } catch (e: any) { setError(e.message); } };
  useEffect(() => {
    if (!isAdmin()) return;
    void load();
    const timer = setInterval(loadUsage, 60000);
    window.addEventListener('quota-refresh', loadUsage);
    return () => { clearInterval(timer); window.removeEventListener('quota-refresh', loadUsage); };
  }, []);
  async function action(fn: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await fn(); await load(); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  const list = users.filter(u => String(u.username).toLowerCase().includes(search.toLowerCase()));
  if (!isAdmin()) return <p role="alert">仅管理员可访问用户管理。</p>;
  // 窄屏头部：标题与新增按钮换行堆叠，按钮全宽好点按
  return <div className="space-y-5"><div className="flex flex-wrap gap-3 items-start justify-between"><div className="min-w-0"><h1 className="text-2xl font-semibold">用户管理</h1><p className="text-sm text-ink-500 mt-2">管理员创建账号；每位用户的数据独立，每日推荐默认 {defaultLimit} 次。</p></div><button className="btn-primary w-full sm:w-auto" onClick={() => { setPassword(''); setEditing({ username: '', role: 'user', daily_limit: defaultLimit, disabled: false }); }}>新增用户</button></div>
    {error && <p role="alert" className="text-brand">{error}</p>}
    <p className="text-sm text-ink-500">今日已用 / 每日额度 · {usageDate || '北京时间'} · 每日零点重置</p>
    {usageError && <p role="alert" className="text-brand">{usageError}</p>}
    <label className="block">搜索用户名<input className="input mt-2 w-full sm:max-w-md" value={search} onChange={e => setSearch(e.target.value)} placeholder="输入用户名" /></label>
    {/* 宽屏：表格视图 */}
    <div className="card table-scroll hidden lg:block"><table className="tbl"><thead><tr><th>用户名</th><th>角色</th><th>今日推荐次数（已用 / 额度）</th><th>状态</th><th>操作</th></tr></thead><tbody>{list.map(u => <tr key={u.id}><td>{u.username}{u.id === dataClient.authStore.record?.id && '（当前账号）'}</td><td>{u.role === 'admin' ? '管理员' : '用户'}</td><td>{usageLabel(u)}</td><td>{u.disabled ? '已禁用' : '正常'}</td><td><div className="flex flex-wrap gap-3"><button className="text-brand" disabled={busy} onClick={() => { setPassword(''); setEditing({ ...u }); }}>编辑 / 重置密码</button><button disabled={busy || u.id === dataClient.authStore.record?.id} onClick={() => { if (confirm(`${u.disabled ? '启用' : '禁用'}用户「${u.username}」？`)) void action(() => dataClient.collection('users').update(u.id, { disabled: !u.disabled })); }}>{u.disabled ? '启用' : '禁用'}</button><button className="text-brand" disabled={busy || u.id === dataClient.authStore.record?.id} onClick={() => { if (confirm(`删除用户「${u.username}」？该用户的持仓、推荐及复盘数据也会永久删除，无法恢复。`)) void action(() => dataClient.collection('users').delete(u.id)); }}>删除</button></div></td></tr>)}</tbody></table>{users.length === 0 && <p className="p-5 text-ink-500">暂无账号数据。</p>}</div>
    {/* 窄屏：卡片视图（每个用户一张卡，信息分行、操作按钮换行铺开） */}
    <div className="lg:hidden space-y-3">
      {list.map(u => (
        <div key={u.id} className="card p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium text-ink-900 break-all">{u.username}{u.id === dataClient.authStore.record?.id && <span className="text-ink-400 text-xs">（当前账号）</span>}</p>
              <p className="text-xs text-ink-500 mt-1">{u.role === 'admin' ? '管理员' : '用户'} · 今日推荐 {usageLabel(u)}</p>
            </div>
            <span className={`text-xs px-2 py-1 rounded-full shrink-0 ${u.disabled ? 'bg-brand-soft text-brand' : 'bg-canvas-sunk text-ink-500'}`}>{u.disabled ? '已禁用' : '正常'}</span>
          </div>
          <div className="flex flex-wrap gap-2 pt-1 border-t border-line">
            <button className="btn-line !text-xs !py-1.5 !px-3" disabled={busy} onClick={() => { setPassword(''); setEditing({ ...u }); }}>编辑 / 重置密码</button>
            <button className="btn-line !text-xs !py-1.5 !px-3" disabled={busy || u.id === dataClient.authStore.record?.id} onClick={() => { if (confirm(`${u.disabled ? '启用' : '禁用'}用户「${u.username}」？`)) void action(() => dataClient.collection('users').update(u.id, { disabled: !u.disabled })); }}>{u.disabled ? '启用' : '禁用'}</button>
            <button className="btn-line !text-xs !py-1.5 !px-3 text-brand" disabled={busy || u.id === dataClient.authStore.record?.id} onClick={() => { if (confirm(`删除用户「${u.username}」？该用户的持仓、推荐及复盘数据也会永久删除，无法恢复。`)) void action(() => dataClient.collection('users').delete(u.id)); }}>删除</button>
          </div>
        </div>
      ))}
      {list.length === 0 && <p className="card p-5 text-ink-500">暂无账号数据。</p>}
    </div>
    {editing && <ModalShell label="编辑用户" onClose={() => { if (!busy) setEditing(null); }} className="max-w-lg"><form className="p-6 space-y-5 max-h-[85dvh] overflow-y-auto" onSubmit={e => { e.preventDefault(); void action(async () => {
      if ((!editing.id || password) && password.length < 12) throw new Error('新密码至少12位');
      const body: any = { username: editing.username.trim(), role: editing.role, daily_limit: Number(editing.daily_limit), disabled: !!editing.disabled };
      if (!Number.isInteger(body.daily_limit) || body.daily_limit < 0) throw new Error('每日额度必须是非负整数');
      if (password) Object.assign(body, { password, passwordConfirm: password });
      if (editing.id) await dataClient.collection('users').update(editing.id, body); else await dataClient.collection('users').create(body);
      setPassword(''); setEditing(null);
    }); }}><h2 className="text-lg font-semibold">{editing.id ? '编辑用户 / 重置密码' : '新增用户'}</h2>
      <label className="block">用户名<input className="input mt-2" required value={editing.username} onChange={e => setEditing({ ...editing, username: e.target.value })} /></label>
      <label className="block">角色<select className="input mt-2" disabled={editing.id === dataClient.authStore.record?.id} value={editing.role} onChange={e => setEditing({ ...editing, role: e.target.value })}><option value="user">用户</option><option value="admin">管理员</option></select></label>
      <label className="block">每日推荐额度<input className="input mt-2" type="number" min="0" step="1" required value={editing.daily_limit} onChange={e => setEditing({ ...editing, daily_limit: e.target.value })} /></label>
      <label className="block">{editing.id ? '新密码（留空不修改）' : '密码（至少12位）'}<input className="input mt-2" type="password" autoComplete="new-password" minLength={12} required={!editing.id} value={password} onChange={e => setPassword(e.target.value)} /></label>
      {error && <p role="alert" className="text-brand">{error}</p>}<div className="flex justify-end gap-3"><button type="button" className="btn-line" disabled={busy} onClick={() => setEditing(null)}>取消</button><button className="btn-primary" disabled={busy}>{busy ? '保存中…' : '保存用户'}</button></div>
    </form></ModalShell>}
  </div>;
}
