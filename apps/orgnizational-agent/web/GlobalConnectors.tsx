import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from './api';

interface BaConnector {
  id: string;
  name: string;
  description: string;
  source: string;
  status: 'connected' | 'pending';
  how: string;
}

export function GlobalConnectors() {
  const [error, setError] = useState('');
  const available = useQuery({ queryKey: ['connectors', 'ba'], queryFn: () => api.connectors.list.query({}) });
  const authorize = useMutation({
    mutationFn: (name: string) => api.connectors.authorize.mutate({ name }),
    onSuccess: result => { if (result.url) window.open(result.url, '_blank', 'noopener'); },
    onError: reason => setError(reason instanceof Error ? reason.message : '发起连接失败'),
  });
  const catalog = (available.data?.connectors ?? []) as BaConnector[];
  const connected = catalog.filter(item => item.status === 'connected').length;
  const refresh = async () => {
    setError('');
    try { await available.refetch(); } catch (reason) { setError(reason instanceof Error ? reason.message : '刷新失败'); }
  };

  return (
    <div className="spane on">
      <div className="page">
        <div className="conn-top">
          <div><h2>系统连接</h2><p className="conn-subtitle">公司已开通和当前账号已添加的连接器都列在这里，状态以 BA 为准。</p></div>
          <div className="conn-top-actions"><span>{catalog.length} 个连接器 · {connected} 个已连通</span><button className="btn sm" disabled={available.isFetching} onClick={() => void refresh()}>{available.isFetching ? '刷新中…' : '刷新 BA 状态'}</button></div>
        </div>
        {available.isError ? <div className="login-error">{available.error instanceof Error ? available.error.message : '读取 BA 连接器失败'}</div> : null}
        <div className="conn-list">
          {available.isPending ? <div className="empty" style={{ padding: 26 }}>正在读取 BA 连接器…</div> : null}
          {catalog.map(connector => (
            <div className="conn-row" key={connector.id}>
              <div className="conn-name"><b>{connector.name}</b><span>{connector.description || connector.source}</span></div>
              <div className="conn-how">{connector.how}</div>
              <div className={`conn-status ${connector.status}`}>{connector.status === 'connected' ? '✓ 已连通' : '待连接'}</div>
              <div className="conn-actions">{connector.status === 'pending' ? <button className="btn sm pri" disabled={authorize.isPending} onClick={() => authorize.mutate(connector.id)}>{authorize.isPending ? '打开中…' : '去连接'}</button> : null}</div>
            </div>
          ))}
          {!catalog.length && !available.isPending && !available.isError ? <div className="empty" style={{ padding: 26 }}>BA 里还没有可用的连接器。</div> : null}
        </div>
        {error ? <div className="login-error" style={{ marginTop: 12 }}>{error}</div> : null}
      </div>
    </div>
  );
}
