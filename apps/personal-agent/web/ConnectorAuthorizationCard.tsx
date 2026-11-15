import { useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Link2, LoaderCircle } from 'lucide-react';
import type { ConnectorCard } from '../shared/types';
import { api } from './api';
import { Modal } from './Modal';
import { ConnectorConnection } from './ConnectorConnection';

export function ConnectorAuthorizationCard({ messageId, card }: { messageId: string; card: ConnectorCard }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const view = useQuery({ queryKey: ['connector-card', messageId], queryFn: () => api.connectorCard.query({ messageId }), retry: false, refetchInterval:card.completed ? false : 3000 });
  const completed = view.data?.completed ?? card.completed;
  const connected = view.data?.ready ?? view.data?.status === 'connected';
  const recovery = view.data?.authorizationRequired === true;
  const manual=view.data?.mode==='manual';
  const manualURL = (() => { try { const url=new URL(view.data?.manualURL||''); return url.protocol==='https:' && url.hostname==='open.feishu.cn' && !url.port && !url.username && !url.password && /^\/app(?:\/[^/]+\/auth)?$/.test(url.pathname) ? url.href : undefined; } catch { return undefined; } })();
  const verify = useMutation({mutationFn:()=>api.authorizeDeviceConnector.mutate({name:card.name,messageId,action:'check'}),onSuccess:async()=>{await changed();}});
  const complete = useMutation({ mutationFn: () => api.completeConnectorCard.mutate({ messageId }), onSuccess: async () => {
    setOpen(false);
    await Promise.all([view.refetch(), client.invalidateQueries({ queryKey: ['snapshot'] }), client.invalidateQueries({ queryKey: ['connectors'] })]);
  } });
  useEffect(() => {
    if(recovery && connected && !completed && !complete.isPending && !complete.isError) complete.mutate();
  }, [recovery,connected,completed,complete.isPending,complete.isError]);
  const changed = async () => {
    const current = await api.connectorCard.query({ messageId });
    if (current.status === 'connected' && !current.completed) await complete.mutateAsync();
    else await view.refetch();
  };
  return <section className="connector-authorization-card" aria-label={`连接器授权：${card.label}`}>
    <header>{connected ? <CheckCircle2 size={22} /> : <Link2 size={22} />}<h3>{card.label}</h3></header>
    <span className={`connector-status ${connected ? 'connected' : ''}`} role="status">{view.isPending ? '正在读取状态…' : view.error ? '状态暂不可用' : connected ? recovery ? '权限已核验' : '已连接' : recovery ? '需要补充授权' : '等待授权'}</span>
    <p>{completed ? '本次授权已完成。账号状态以当前连接为准。' : recovery ? '当前操作还有权限或启用项目需要处理，核验通过后自动继续原任务。已有能力仍可使用。' : '完成账号授权后，助手会继续处理你的任务。连接信息仅在连接卡片或授权窗口填写。'}</p>
    {recovery && !completed && <><p>{view.data?.nextAction}</p>{view.data?.capabilityNames?.map(name=><p key={name}>{name}</p>)}</>}
    {view.data?.reason && !completed && <p>{view.data.reason}</p>}
    {(view.error || complete.error || verify.error) && <p className="error" role="alert">{view.error?.message || complete.error?.message || verify.error?.message}</p>}
    {view.error ? <button className="secondary-button" onClick={() => { void view.refetch(); }}>刷新状态</button> : !completed && <button className="settings-primary" disabled={view.isPending || complete.isPending || view.data?.connectionChanged} onClick={() => { if (connected) complete.mutate(); else setOpen(true); }}>{complete.isPending ? <><LoaderCircle size={16} className="spin" />正在继续…</> : connected ? '继续任务' : recovery ? manual?'查看处理步骤':view.data?.mode==='enable'?'启用本次操作':'补充授权' : '连接账号'}</button>}
    {open && <Modal title={`授权连接 ${card.label}`} onClose={() => { setOpen(false); void view.refetch(); }}>{manual ? <div><p>{view.data?.nextAction}</p>{view.data?.capabilityNames?.map(name=><p key={name}>{name}</p>)}{manualURL&&<a href={manualURL} target="_blank" rel="noopener noreferrer">打开飞书权限管理</a>}<button className="settings-primary" disabled={verify.isPending} onClick={()=>verify.mutate()}>{verify.isPending?'正在核验…':'我已处理，重新核验'}</button></div> : <ConnectorConnection key={view.data?.capabilities.join(" ")} name={card.name} label={card.label} authorizationMessageId={messageId} authorizationDescription={view.data && 'authorizationDescription' in view.data ? view.data.authorizationDescription : undefined} authorizationCapabilities={recovery && !manual ? view.data?.capabilities : undefined} request={!manual} onRequestClose={() => setOpen(false)} onChanged={changed} />}</Modal>}
  </section>;
}
