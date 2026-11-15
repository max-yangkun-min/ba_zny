import { useDeveloperMode } from './developer-mode';
import { ConnectorPushFrequency } from './ConnectorPushFrequency';
import { ConnectorSetupAction } from './ConnectorSetup';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Grid2X2, Link2, LoaderCircle, RefreshCw, Search, X } from 'lucide-react';
import { api } from './api';
import './connectors.css';
import { ConnectorConnection } from './ConnectorConnection';
import { ConnectorDetailLayout, ConnectorIcon, connectorSourceLabel as sourceLabel, connectorStatusLabel as statusLabel } from './ConnectorDetailLayout';
import { ConnectorRulesPanel } from '@blade-hq/agent-react/connectors';
import type { Connector } from '../server/connectors';

export function Connectors({ initialConnectorName = null, onOpenPush, onOpenRules }: { initialConnectorName?: string | null; onOpenPush?: () => void; onOpenRules?: () => void } = {}) {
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
      <ConnectorDetails key={selected.name} connector={selected} refresh={rulesRefresh} onOpenPush={onOpenPush} onOpenRules={onOpenRules} onChanged={async () => { await catalog.refetch(); setRulesRefresh(value => value + 1); }} onDeleted={async () => { cache.removeQueries({ queryKey: ['connector', selected.name], exact: true }); setSelectedName(null); await catalog.refetch(); }} />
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

function ConnectorDetails({connector,refresh,onOpenPush,onOpenRules,onChanged,onDeleted}: {connector:Connector;refresh:number;onOpenPush?:()=>void;onOpenRules?:()=>void;onChanged:()=>Promise<void>;onDeleted:()=>Promise<void>}) {
 const { enabled: developerMode } = useDeveloperMode();
 const cache=useQueryClient();
 const read=useCallback(() => api.connectorRules.query({name:connector.name}),[connector.name]);
 const update=useCallback((set: Parameters<typeof api.updateConnectorRules.mutate>[0]['set']) => api.updateConnectorRules.mutate({name:connector.name,set}),[connector.name]);
 const actions=connector.source==='personal' ? [{id:'delete',description:'从连接器列表中移除，需要时重新创建',label:'删除连接器',danger:true,disabled:connector.available && connector.connection.status!=='disconnected',confirmation:{title:`删除${connector.display_name || connector.name}？`,description:'删除后将从连接器列表中移除，需要重新创建才能使用。请先断开连接。'},run:async()=>{await api.deleteConnector.mutate({name:connector.name});await onDeleted();}}] : [];
 if (!connector.available) return <ConnectorDetailLayout connector={connector} actions={actions}><p>此连接器暂不可用，请联系管理员检查；个人连接器可以删除后重新创建。</p></ConnectorDetailLayout>;
 return <ConnectorConnection name={connector.name} label={connector.display_name || connector.name} onChanged={async()=>{await Promise.all([cache.invalidateQueries({queryKey:['pushTokens']}),onChanged()]);}} detail={{ title: connector.display_name || connector.name, icon: <ConnectorIcon connector={connector} />, rules: <ConnectorRulesPanel compact key={connector.name} read={read} update={update} refresh={refresh} className="pa-connector-rules" />, preferences: connector.name==='connector.builtin.feishu' ? <ConnectorPreferences name={connector.name} onOpenRules={onOpenRules} /> : undefined, pushFrequency: <ConnectorPushFrequency connector={connector.name} />, onOpenPush: developerMode ? onOpenPush : undefined, actions }} />;
}

function ConnectorPreferences({name,onOpenRules}: {name:string;onOpenRules?:()=>void}) {
 const rules=useQuery({queryKey:['connectorQuestionnaire',name],queryFn:()=>api.connectorQuestionnaire.query({name:'connector.builtin.feishu'})});
 const items=rules.data?.rules.filter(rule=>rule.source===name) ?? [];
 return <div className="space-y-4">
  {rules.isPending ? <p role="status">正在读取助手偏好…</p> : rules.error ? <p role="alert">偏好暂时无法读取。<button type="button" onClick={()=>void rules.refetch()}>重试</button></p> : items.length ? <div className="settings-surface">{items.map(rule => {
   const separator = rule.text.search(/[:：]/);
   return <div key={rule.id} className="border-t border-[var(--settings-line)] py-4 first:border-t-0 first:pt-0 last:pb-0">{separator < 0 ? <p className="m-0 break-words leading-6">{rule.text}</p> : <dl className="m-0 grid grid-cols-[96px_minmax(0,1fr)] gap-4"><dt className="break-words text-xs leading-6 text-[var(--color-subtle)]">{rule.text.slice(0, separator).trim()}{'default' in rule && rule.default ? '（默认）' : ''}</dt><dd className="m-0 break-words leading-6">{rule.text.slice(separator + 1).trim()}</dd></dl>}</div>;
  })}</div> : <p className="settings-hint">暂时没有可用的飞书偏好。</p>}
  <p className="settings-hint">这些是规则，可以在「规则」页修改或删除；也可以点「重新设置」填写。</p>
  <div className="flex flex-wrap items-center gap-4"><ConnectorSetupAction />{onOpenRules && <button type="button" className="settings-link" onClick={onOpenRules}>在「规则」里查看全部</button>}</div>
 </div>;
}
