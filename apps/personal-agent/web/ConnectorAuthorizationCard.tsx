import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Link2, LoaderCircle } from 'lucide-react';
import type { ConnectorCard } from '../shared/types';
import { api } from './api';
import { Modal } from './Modal';
import { ConnectorConnection } from './ConnectorConnection';

export function ConnectorAuthorizationCard({ messageId, card }: { messageId: string; card: ConnectorCard }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const view = useQuery({ queryKey: ['connector-card', messageId], queryFn: () => api.connectorCard.query({ messageId }), retry: false });
  const completed = view.data?.completed ?? card.completed;
  const connected = view.data?.status === 'connected';
  const complete = useMutation({ mutationFn: () => api.completeConnectorCard.mutate({ messageId }), onSuccess: async () => {
    setOpen(false);
    await Promise.all([view.refetch(), client.invalidateQueries({ queryKey: ['snapshot'] }), client.invalidateQueries({ queryKey: ['connectors'] })]);
  } });
  const changed = async () => {
    const current = await api.connectorCard.query({ messageId });
    if (current.status === 'connected' && !current.completed) await complete.mutateAsync();
    else await view.refetch();
  };
  return <section className="connector-authorization-card" aria-label={`连接器授权：${card.label}`}>
    <header>{connected ? <CheckCircle2 size={22} /> : <Link2 size={22} />}<h3>{card.label}</h3></header>
    <span className={`connector-status ${connected ? 'connected' : ''}`} role="status">{view.isPending ? '正在读取状态…' : view.error ? '状态暂不可用' : connected ? '已连接' : '等待授权'}</span>
    <p>{completed ? '本次连接已完成。账号状态以当前连接为准。' : '完成账号授权后，助手会继续处理你的任务。密码和密钥仅在授权窗口中填写。'}</p>
    {(view.error || complete.error) && <p className="error" role="alert">{view.error?.message || complete.error?.message}</p>}
    {view.error ? <button className="secondary-button" onClick={() => { void view.refetch(); }}>刷新状态</button> : !completed && <button className="settings-primary" disabled={view.isPending || complete.isPending} onClick={() => { if (connected) complete.mutate(); else setOpen(true); }}>{complete.isPending ? <><LoaderCircle size={16} className="spin" />正在继续…</> : connected ? '继续任务' : '连接账号'}</button>}
    {open && <Modal title={`授权连接 ${card.label}`} onClose={() => { setOpen(false); void view.refetch(); }}><ConnectorConnection name={card.name} label={card.label} request onRequestClose={() => setOpen(false)} onChanged={changed} /></Modal>}
  </section>;
}
