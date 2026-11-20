import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint, ConnectorRef } from '../shared/blueprint';
import { api } from './api';

interface BaConnector {
  id: string;
  name: string;
  description: string;
  source: string;
  status: 'connected' | 'pending';
  how: string;
  authorizeUrl: string | null;
}

export function WorkbenchConnectors({ blueprint }: { blueprint: Blueprint }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const connectors = blueprint.capability.connectors;
  const available = useQuery({ queryKey: ['connectors', 'ba'], queryFn: () => api.connectors.list.query({}) });
  const integration = useQuery({ queryKey: ['workbench', 'integration', blueprint.id], queryFn: () => api.workbench.integration.query({ id: blueprint.id }) });

  const rotate = useMutation({
    mutationFn: () => api.workbench.rotateToken.mutate({ id: blueprint.id }),
    onSuccess: result => {
      queryClient.setQueryData(['workbench', 'integration', blueprint.id], result.info);
      void queryClient.invalidateQueries({ queryKey: ['workbench', 'pa', blueprint.id] });
      setCopied('');
      const { failed } = result.paSync;
      setError(failed.length ? `Token 已刷新，但有 ${failed.length} 位成员的助手同步失败：${failed.map(item => item.error).join('；')}` : '');
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '刷新发起 Webhook 失败'),
  });
  const save = useMutation({
    mutationFn: (next: ConnectorRef[]) => api.workbench.updateConfig.mutate({ id: blueprint.id, connectors: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['blueprint', blueprint.id] });
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      setError('');
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '保存失败'),
  });
  const authorize = useMutation({
    mutationFn: (name: string) => api.connectors.authorize.mutate({ name }),
    onSuccess: result => { if (result.url) window.open(result.url, '_blank', 'noopener'); },
    onError: reason => setError(reason instanceof Error ? reason.message : '发起连接失败'),
  });
  const copy = async (value: string, key: string) => {
    try { await navigator.clipboard.writeText(value); setCopied(key); } catch { setCopied(''); }
  };

  const catalog = (available.data?.connectors ?? []) as BaConnector[];
  const byId = new Map(catalog.map(item => [item.id, item]));
  const selected = new Set(connectors.map(item => item.id));
  const statusOf = (connector: ConnectorRef) => byId.get(connector.id)?.status ?? connector.status;
  const connected = connectors.filter(connector => statusOf(connector) === 'connected').length;
  const add = (item: BaConnector) => save.mutate([...connectors, { id: item.id, name: item.name, status: item.status, how: item.how }]);
  const remove = (connector: ConnectorRef) => save.mutate(connectors.filter(item => item.id !== connector.id));
  const refresh = async () => {
    setError('');
    try { await available.refetch(); } catch (reason) { setError(reason instanceof Error ? reason.message : '刷新失败'); }
  };
  const aiText = integration.data?.startUrl ? [
    `# ${blueprint.name} · 对外接口`,
    '',
    '## 发起任务',
    `POST ${integration.data.startUrl}`,
    'Content-Type: application/json',
    '',
    'Body:',
    '{',
    '  "title": "任务标题",',
    '  "content": "任务内容或备注",',
    '  "assigneeId": "可选，工作台成员 ID；不传则从工作台成员中随机分配"',
    '}',
    '',
    '## 工作台成员 ID',
    `GET ${integration.data.membersUrl ?? ''}`,
    '返回 JSON：{ "members": [{ "id": "...", "name": "...", "role": "..." }] }',
    '',
    ...(integration.data.members ?? []).map(member => `- ${member.name}（${member.role}）：${member.id}`),
    '',
    '## 确认点',
    '外部系统 GET 下面的索引 URL，拿到当前任务确认 Webhook 后逐条 POST。',
    ...(integration.data.confirmations ?? []).map(point => `- ${point.label}（${point.kind === 'self' ? '自己确认' : '他人确认'}）：${point.indexUrl}`),
    '',
    '注意：assigneeId 必须是本工作台成员；外部确认点不能代替本人确认。',
  ].join('\n') : '';

  return (
    <div className="spane on">
      <div className="page">
        <div className="conn-top">
          <div><h2>系统连接</h2><p className="conn-subtitle">只显示这个工作台接上的系统；需要时从 BA 全量连接器里添加。</p></div>
          <div className="conn-top-actions"><span>{connected} / {connectors.length} 已连通</span><button className="btn sm" disabled={available.isFetching} onClick={() => void refresh()}>{available.isFetching ? '刷新中…' : '刷新状态'}</button><button className="btn pri sm" onClick={() => setOpen(true)}>＋ 添加系统连接</button></div>
        </div>

        <div className="conn-list">
          {connectors.map(connector => {
            const current = byId.get(connector.id);
            const status = statusOf(connector);
            return (
              <div className="conn-row" key={connector.id}>
                <div className="conn-name"><b>{connector.name}</b><span>{current?.description || connector.how}</span></div>
                <div className="conn-how">{current?.how || connector.how}</div>
                <div className={`conn-status ${status}`}>{status === 'connected' ? '✓ 已连通' : '待连接'}</div>
                <div className="conn-actions">
                  {status === 'pending' ? <button className="btn sm pri" disabled={authorize.isPending} onClick={() => authorize.mutate(connector.id)}>{authorize.isPending ? '打开中…' : '去连接'}</button> : null}
                  <button className="btn sm" disabled={save.isPending} onClick={() => remove(connector)}>移除</button>
                </div>
              </div>
            );
          })}
          {!connectors.length ? <div className="empty" style={{ padding: 26 }}>这个工作台还没有接系统。点右上角从 BA 连接器里添加。</div> : null}
        </div>
        {error && !open ? <div className="login-error" style={{ marginTop: 12 }}>{error}</div> : null}

        <div className="integration-panel">
          <div className="au-top">
            <div className="greet"><h4>对外接口</h4><p>固定发起入口；确认页按每个任务单独生成，请到任务详情里分享。</p></div>
          </div>
          {integration.isError ? <div className="login-error">{integration.error instanceof Error ? integration.error.message : '读取接口失败'}</div> : null}
                    <div className="integration-card">
            <div className="confirmation-webhook" style={{ borderTop: 0, paddingTop: 0, marginTop: 0 }}>
              <div className="confirmation-hd">
                <span><b>发起任务</b><em>固定入口 · 流程顶部关联步骤</em></span>
                <button className="btn sm" disabled={rotate.isPending} onClick={() => rotate.mutate()}>{rotate.isPending ? '刷新中…' : integration.data?.startUrl ? '刷新' : '生成'}</button>
              </div>
              {integration.data?.startUrl ? (
                <div className="int-url"><input readOnly value={integration.data.startUrl} onFocus={event => event.currentTarget.select()} /><button className="btn sm" onClick={() => void copy(integration.data!.startUrl!, 'start')}>{copied === 'start' ? '已复制' : '复制'}</button></div>
              ) : <p className="int-empty">还没有生成发起 Webhook。</p>}
              {integration.data?.startUrl ? (
                <div className="int-webhook-doc">
                  <p>发起任务时可在 JSON body 里传 <code>assigneeId</code> 指定负责人；不传时从下方工作台成员中随机分配。</p>
                  <div className="int-head" style={{ marginTop: 4 }}><b>工作台成员 ID</b><span>用于 Webhook 的 assigneeId 参数，也可通过下面接口实时查询</span></div>
                  <div className="int-url"><input readOnly value={integration.data.membersUrl ?? ''} onFocus={event => event.currentTarget.select()} /><button className="btn sm" onClick={() => void copy(integration.data!.membersUrl!, 'members')}>{copied === 'members' ? '已复制' : '复制'}</button></div>
                  <div className="int-member-list">
                    {(integration.data.members ?? []).map(member => <div key={member.id}><b>{member.name}</b><span>{member.role}</span><code>{member.id}</code></div>)}
                    {!integration.data.members?.length ? <p className="int-empty">这个工作台还没有成员。</p> : null}
                  </div>
                </div>
              ) : null}
            </div>
            {aiText ? (
              <div className="int-ai-box">
                <div className="int-head"><b>接入说明</b><span>可直接复制给 AI 或外部系统；包含发起、成员 ID 和确认点说明</span></div>
                <textarea readOnly value={aiText} onFocus={event => event.currentTarget.select()} rows={10} />
                <div className="int-ai-actions"><button className="btn sm" onClick={() => void copy(aiText, 'ai')}>{copied === 'ai' ? '已复制' : '复制给 AI'}</button></div>
              </div>
            ) : null}
            <div className="int-head" style={{ marginTop: 8 }}><b>确认点</b><span>这个 URL 返回当前阶段所有任务的确认 Webhook；外部系统 GET 后逐条 POST 即可</span></div>
            {(integration.data?.confirmations ?? []).length ? (integration.data!.confirmations).map(point => (
              <div className="confirmation-webhook" key={point.id}>
                <div className="confirmation-hd">
                  <span><b>{point.label}</b><em>{point.kind === 'self' ? '自己确认' : '他人确认'}</em></span>
                </div>
                <div className="int-url"><input readOnly value={point.indexUrl} onFocus={event => event.currentTarget.select()} /><button className="btn sm" onClick={() => void copy(point.indexUrl, `cp-${point.id}`)}>{copied === `cp-${point.id}` ? '已复制' : '复制'}</button></div>
              </div>
            )) : <p className="int-empty">流程里还没有确认点。给步骤加自己确认或他人确认后，这里会自动生成。</p>}
          </div>
        </div>

        {open ? (
          <div className="modal-mask" onClick={() => setOpen(false)}>
            <div className="modal" onClick={event => event.stopPropagation()}>
              <div className="modal-hd"><div><h2>添加系统连接</h2><p>从 BA 全量连接器里选择；只把这个工作台需要的接上。</p></div><button className="close" onClick={() => setOpen(false)}>×</button></div>
              {available.isError ? <div className="login-error" style={{ margin: '0 20px 10px' }}>{available.error instanceof Error ? available.error.message : '读取 BA 连接器失败'}</div> : null}
              <div className="publish-list">
                {available.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取 BA 连接器…</div> : null}
                {catalog.map(item => {
                  const current = selected.has(item.id);
                  return (
                    <div className="publish-person" key={item.id}>
                      <span className="skill-pick-name"><b>{item.name}</b><em>{item.description || item.source}</em></span>
                      <span className="publish-role">{item.source}</span>
                      {current ? <span className="conn-picked">已接入</span> : <button className="btn sm" disabled={save.isPending} onClick={() => add(item)}>接上</button>}
                    </div>
                  );
                })}
                {!available.isPending && !catalog.length ? <div className="empty" style={{ padding: 24 }}>BA 里还没有可用的连接器。</div> : null}
              </div>
              {error ? <div className="login-error" style={{ margin: '0 20px' }}>{error}</div> : null}
              <div className="modal-ft"><span>已接入 {connectors.length} 个系统</span><div><button className="btn" onClick={() => setOpen(false)}>完成</button></div></div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
