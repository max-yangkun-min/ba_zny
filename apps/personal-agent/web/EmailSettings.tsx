import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

export function EmailSettings({ owner, isAdmin }: { owner: string; isAdmin: boolean }) {
  const identity = useQuery({ queryKey: ['emailIdentity', owner], queryFn: () => api.email.identity.query() });
  return <section className="email-settings" aria-label="助手邮箱">
    <h3 className="settings-group-title">助手邮箱</h3>
    <div className="settings-form-card">
    {identity.isPending && <p className="muted">正在读取发件地址…</p>}
    {identity.error && <p className="error">{identity.error.message}</p>}
    {identity.data && <><p>{identity.data.address}</p><p className="muted">{identity.data.enabled ? '可通过对话让助手发送邮件。' : '邮件发送尚未启用，请联系管理员。'}此地址暂不接收回复。</p></>}
    </div>
    {isAdmin && <AdminEmailSettings owner={owner} />}
  </section>;
}

function AdminEmailSettings({ owner }: { owner: string }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['emailSettings', owner], queryFn: () => api.email.settings.query() });
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [saved, setSaved] = useState(false);
  const save = useMutation({ mutationFn: () => api.email.configure.mutate({ enabled: enabled ?? query.data?.enabled ?? false, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }), onSuccess: async settings => {
    client.setQueryData(['emailSettings', owner], settings);
    setApiKey(''); setEnabled(null); setSaved(true);
    await Promise.all([client.invalidateQueries({ queryKey: ['emailSettings', owner] }), client.invalidateQueries({ queryKey: ['emailIdentity', owner] })]);
  } });
  if (query.isPending) return <p className="muted">正在读取邮件设置…</p>;
  if (query.error) return <p className="error">{query.error.message}</p>;
  return <section className="model-settings" aria-label="邮件发送配置">
    <h3 className="settings-group-title">邮件发送配置</h3>
    <div className="settings-form-card">
    <p className="muted">以下为管理员共享配置，使用 Resend 发送，发信域名为 {query.data.domain}。</p>
    <label className="email-toggle"><input type="checkbox" checked={enabled ?? query.data.enabled} disabled={save.isPending} onChange={e => { setEnabled(e.target.checked); setSaved(false); }} />启用邮件发送</label>
    <label>邮件服务密钥<input type="password" autoComplete="new-password" value={apiKey} disabled={save.isPending} placeholder={query.data.keyConfigured ? '已配置，留空保留；填写新密钥以替换' : '填写 Resend API key'} onChange={e => { setApiKey(e.target.value); setSaved(false); }} /></label>
    <p className="muted">请使用 Full access 权限的密钥，以支持发送及投递查询；仅 Sending access 无法查询结果。</p>
    {save.error && <p className="error" role="alert">{save.error.message}</p>}
    {saved && <output>邮件设置已保存</output>}
    <button type="button" className="secondary-button" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? '正在保存…' : '保存邮件设置'}</button>
    </div>
  </section>;
}
