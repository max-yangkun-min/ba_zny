import { ConnectorGuideAction } from './ConnectorGuideAction';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, ChevronRight, Database, Grid2X2, Link2, LoaderCircle, LogOut, RefreshCw, Search, Settings as SettingsIcon, X } from 'lucide-react';
import { api } from './api';
import './connectors.css';
import { ConnectorConnection } from './ConnectorConnection';
import { ConnectorDetailLayout, ConnectorIcon, connectorSourceLabel as sourceLabel, connectorStatusLabel as statusLabel } from './ConnectorDetailLayout';
import { ConnectorRulesPanel } from '@blade-hq/agent-react/connectors';
import type { Connector } from '../server/connectors';

export function Connectors({ initialConnectorName = null }: { initialConnectorName?: string | null } = {}) {
  const cache = useQueryClient();
  const catalog = useQuery({ queryKey: ['connectors'], queryFn: () => api.connectors.query(), retry: false, staleTime: 0 });
  const [query, setQuery] = useState('');
 const [rulesRefresh,setRulesRefresh]=useState(0);
  const [filter, setFilter] = useState<'all' | 'connected'>('all');
  const [selectedName, setSelectedName] = useState<string | null>(initialConnectorName);
  const back = useRef<HTMLButtonElement>(null);
  const listFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (selectedName) back.current?.focus(); else listFocus.current?.focus(); }, [selectedName]);
  const all = catalog.data?.connectors ?? [];
  const selected = all.find(c => c.name === selectedName);
  const connectedCount = all.filter(c => c.connection.status === 'connected').length;
  const visible = all.filter(c => (filter === 'all' || c.connection.status === 'connected') && `${c.display_name} ${c.description} ${c.name}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="connector-settings">
    {selected ? <>
      <button ref={back} className="settings-back" onClick={() => setSelectedName(null)}><ArrowLeft size={18} />连接器</button>
      <ConnectorDetails key={selected.name} connector={selected} refresh={rulesRefresh}>
      {!selected.available ? <p role="status">{selected.source === 'personal' ? '此连接器暂不可用，可以删除后重新创建。' : '此连接器暂不可用，请联系管理员检查。'}</p> : <ConnectorConnection key={selected.name} name={selected.name} label={selected.display_name || selected.name} initialPage={selected.name === initialConnectorName ? 'manage' : undefined} onChanged={async () => {await catalog.refetch();setRulesRefresh(value => value+1)}} />}
      {selected.source === 'personal' && <DeleteConnector key={selected.name} connector={selected} onDeleted={async () => { cache.removeQueries({ queryKey: ['connector', selected.name], exact: true }); setSelectedName(null); await catalog.refetch(); }} />}
      </ConnectorDetails>
    </> : <>
      <p className="settings-hint">连接你使用的应用与服务。</p>
      <div className="connector-toolbar"><label className="connector-search"><Search size={19} /><input aria-label="搜索连接器" placeholder="搜索连接器" value={query} onChange={e => setQuery(e.target.value)} />{query && <button aria-label="清除搜索" onClick={() => setQuery('')}><X size={16} /></button>}</label><button className="connector-refresh" aria-label="刷新连接器" disabled={catalog.isFetching} onClick={() => { void catalog.refetch(); }}><RefreshCw size={18} className={catalog.isFetching ? 'spin' : ''} /></button></div>
      <div className="connector-filters" aria-label="连接器筛选"><button aria-pressed={filter === 'all'} className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>全部{catalog.data && <span>{all.length}</span>}</button><button aria-pressed={filter === 'connected'} className={filter === 'connected' ? 'selected' : ''} onClick={() => setFilter('connected')}>已连接{catalog.data && <span>{connectedCount}</span>}</button></div>
      {catalog.isPending ? <div className="connector-empty" role="status"><LoaderCircle className="spin" size={24} /><p>正在读取连接器…</p></div> : catalog.error ? <div className="connector-empty" role="alert"><Link2 size={28} /><h3>连接器暂时无法加载</h3><p>{catalog.error.message}</p><button className="secondary-button" onClick={() => { void catalog.refetch(); }}>重新加载</button></div> : <>
        <div className="connector-section-label"><span>{query ? '搜索结果' : filter === 'connected' ? '已连接的应用' : '你的应用与服务'}</span></div>
        {!visible.length ? <div className="connector-empty"><Grid2X2 size={30} /><h3>{query ? '没有找到相关连接器' : filter === 'connected' ? '还没有已连接的应用' : '还没有连接器'}</h3><p>{query ? '试试其他名称或关键词。' : '告诉助手你想连接的应用，生成后回到这里刷新并连接。'}</p></div> : <div className="connector-list">{visible.map(connector => <button key={connector.name} className="connector-card" disabled={!connector.available && connector.source !== 'personal'} onClick={e => { listFocus.current = e.currentTarget; setSelectedName(connector.name); }}><ConnectorIcon connector={connector} /><div className="connector-card-copy"><strong>{connector.display_name || connector.name}</strong><p>{connector.description || sourceLabel(connector.source)}</p>{connector.connection.account_label && <small>{connector.connection.account_label}</small>}</div><span className={`connector-status ${connector.connection.status === 'connected' ? 'connected' : ''}`}>{connector.available ? statusLabel(connector.connection.status) : '暂不可用'}</span><ChevronRight size={17} /></button>)}</div>}
        <p className="settings-footnote">点击连接器可查看详情、连接或断开账号；个人连接器断开后可以删除。</p>
      </>}
    </>}
  </section>;
}

function DeleteConnector({ connector, onDeleted }: { connector: Connector; onDeleted: () => Promise<unknown> }) {
  const [confirm, setConfirm] = useState(false);
  const removable = connector.connection.status === 'disconnected';
  const deletion = useMutation({ mutationFn: () => api.deleteConnector.mutate({ name: connector.name }), onSuccess: onDeleted });
  return <div className="connector-manage">
    {deletion.error && <p className="error" role="alert">{deletion.error.message}</p>}
    {confirm ? <div className="connector-disconnect-confirm"><p>删除“{connector.display_name || connector.name}”？删除后它将从你的连接器列表移除，需要重新创建才能使用。</p><div>
      <button className="secondary-button" disabled={deletion.isPending} onClick={() => { setConfirm(false); deletion.reset(); }}>取消</button>
      <button className="settings-danger" disabled={!removable || deletion.isPending} onClick={() => deletion.mutate()}>{deletion.isPending ? '正在删除…' : '确认删除'}</button>
    </div></div> : <><button className="settings-danger" disabled={!removable} onClick={() => { deletion.reset(); setConfirm(true); }}>删除连接器</button>{!removable && <p className="connector-action-note">请先断开连接，再删除连接器。</p>}</>}
  </div>;
}

function ConnectorDetails({connector,children,refresh}: React.PropsWithChildren<{connector:Connector;refresh:number}>) {
 const [count,setCount]=useState<number | null>(null);
 const [operations,setOperations]=useState<number | null>(null);
 const counts=useCallback((groups:number,tools?:number) => {setCount(groups);setOperations(tools ?? null);},[]);
 const read=useCallback(() => api.connectorRules.query({name:connector.name}),[connector.name]);
 const update=useCallback((set: Parameters<typeof api.updateConnectorRules.mutate>[0]['set']) => api.updateConnectorRules.mutate({name:connector.name,set}),[connector.name]);
 return <ConnectorDetailLayout connector={connector} rulesCount={count} operationsCount={operations}>
   {children}
   {connector.name === 'connector.builtin.feishu' && <div className="rules-source-heading"><span>助手偏好</span><ConnectorGuideAction name={connector.name} /></div>}
   {connector.name==='connector.builtin.feishu' && count!=null && <p className="settings-footnote">提供的操作 {operations ?? connector.operations} 项 · {count} 条规则</p>}
   {connector.available && <ConnectorRulesPanel key={connector.name} read={read} update={update} onCountChange={counts} refresh={refresh} className="pa-connector-rules" />}
 </ConnectorDetailLayout>;
}
