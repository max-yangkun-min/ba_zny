import { FormSelect } from './FormSelect';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

type Preferences = { timeZone: string; quietStart: string; quietEnd: string };
export function ProactiveSettings({ isAdmin }: { isAdmin: boolean }) {
  const client = useQueryClient();
  const prefs = useQuery({ queryKey: ['proactivePreferences'], queryFn: () => api.proactive.preferences.query() });
  const interval = useQuery({ queryKey: ['proactiveInterval'], queryFn: () => api.proactive.interval.query(), enabled: isAdmin });
  const [draft, setDraft] = useState<Preferences | null>(null);
  const [minutes, setMinutes] = useState<number | null>(null);
  const value = draft ?? prefs.data ?? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, quietStart: '00:00', quietEnd: '08:00' };
  const save = useMutation({ mutationFn: () => api.proactive.save.mutate(value), onSuccess: data => { client.setQueryData(['proactivePreferences'], data); setDraft(null); } });
  const configure = useMutation({ mutationFn: () => api.proactive.configure.mutate({ intervalMinutes: minutes ?? interval.data!.intervalMinutes }), onSuccess: data => { client.setQueryData(['proactiveInterval'], data); setMinutes(null); } });
  const update = (patch: Partial<Preferences>) => { setDraft({ ...value, ...patch }); save.reset(); };
  if (prefs.isPending) return <p className="muted">正在加载主动关注设置…</p>;
  if (prefs.error) return <p className="error" role="alert">设置加载失败 <button onClick={() => void prefs.refetch()}>重试</button></p>;
  const timeZones = [...new Set([value.timeZone, ...Intl.supportedValuesOf('timeZone')])];
  return <section className="model-settings proactive-settings" aria-label="主动关注设置">
    <h3 className="settings-group-title">主动关注</h3>
    <form className="settings-form-card" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
      <label>免打扰开始<input type="time" required value={value.quietStart} onChange={event => update({ quietStart: event.target.value })} /></label>
      <label>免打扰结束<input type="time" required value={value.quietEnd} onChange={event => update({ quietEnd: event.target.value })} /></label>
      <label>所在时区<FormSelect label="所在时区" value={value.timeZone} onValueChange={timeZone => update({ timeZone })} options={timeZones.map(zone => ({ value: zone, label: zone === 'Asia/Shanghai' ? '中国时间 · 上海' : zone }))} /></label>
      <p className="settings-hint">免打扰期间不主动检查目标。起止时间相同表示不设免打扰，定时任务不受影响。</p>
      {save.error && <p className="error" role="alert">{save.error.message}</p>}{save.isSuccess && <p role="status">已保存</p>}
      <button className="secondary-button" disabled={save.isPending || !draft}>{save.isPending ? '正在保存…' : '保存免打扰设置'}</button>
    </form>
    {isAdmin && <form className="settings-form-card" onSubmit={event => { event.preventDefault(); configure.mutate(); }}>
      <label>检查间隔（所有用户）<span className="proactive-hours"><input type="number" min="0.5" max="24" step="0.5" required disabled={!interval.data || configure.isPending} value={(minutes ?? interval.data?.intervalMinutes ?? 120) / 60} onChange={event => { setMinutes(Number(event.target.value) * 60); configure.reset(); }} /> 小时</span></label>
      {interval.error && <p className="error" role="alert">{interval.error.message} <button type="button" onClick={() => void interval.refetch()}>重试</button></p>}
      {configure.error && <p className="error" role="alert">{configure.error.message}</p>}{configure.isSuccess && <p role="status">已保存</p>}
      <button className="secondary-button" disabled={!interval.data || configure.isPending || minutes === null}>{configure.isPending ? '正在保存…' : '保存检查间隔'}</button>
    </form>}
  </section>;
}
