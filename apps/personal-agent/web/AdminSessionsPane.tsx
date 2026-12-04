import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, ShieldAlert, Trash2, XCircle } from 'lucide-react';
import { api, time } from './api';

export function AdminSessionsPane({ onError }: { onError: (message: string) => void }) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const overview = useQuery({
    queryKey: ['adminSessions', 'overview'],
    queryFn: () => api.adminSessions.overview.query(),
  });

  const refresh = () => {
    setNotice('');
    void qc.invalidateQueries({ queryKey: ['adminSessions', 'overview'] });
  };

  const clearPending = useMutation({
    mutationFn: (conversationId?: string) => api.adminSessions.clearPending.mutate(conversationId ? { conversationId } : {}),
    onSuccess: (res, conversationId) => {
      setConfirmClearAll(false);
      setNotice(conversationId
        ? `已清理该会话 ${res.cancelledCommands} 条待发消息`
        : `已全局清理 ${res.cancelledCommands} 条待发消息、${res.cancelledEvents} 条待消费外部事件`);
      void qc.invalidateQueries({ queryKey: ['adminSessions', 'overview'] });
    },
    onError: e => onError(e.message),
  });

  const killConversation = useMutation({
    mutationFn: (conversationId: string) => api.adminSessions.killConversation.mutate({ conversationId }),
    onSuccess: res => {
      setNotice(`已强行终止会话（取消 ${res.cancelledCommands} 条待发消息，中断 ${res.interruptedRuns} 个运行中任务）`);
      void qc.invalidateQueries({ queryKey: ['adminSessions', 'overview'] });
    },
    onError: e => onError(e.message),
  });

  const data = overview.data;

  return <section className="settings-section">
    <div className="settings-head">
      <div>
        <h3>系统会话与待发消息管理</h3>
        <p className="settings-hint">仅系统管理员可见。用于排查异常积压、手动清空待发消息或强行终止卡死会话。</p>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" className="secondary-button" disabled={overview.isFetching} onClick={refresh}>
          <RefreshCw size={15} />刷新
        </button>
        {confirmClearAll ? <>
          <button type="button" className="settings-danger" disabled={clearPending.isPending} onClick={() => clearPending.mutate(undefined)}>
            确认全局清空
          </button>
          <button type="button" className="secondary-button" disabled={clearPending.isPending} onClick={() => setConfirmClearAll(false)}>
            取消
          </button>
        </> : (
          <button type="button" className="settings-danger" disabled={clearPending.isPending || (!data?.pendingCommands && !data?.pendingChannelEvents)} onClick={() => setConfirmClearAll(true)}>
            <Trash2 size={15} />一键清空全部待发
          </button>
        )}
      </div>
    </div>

    {notice && <p role="status" className="settings-hint">{notice}</p>}
    {overview.error && <p className="error" role="alert">{overview.error.message}</p>}

    {data && (
      <div className="settings-surface" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 12, padding: 12 }}>
        <div><div className="settings-hint">待发消息</div><strong>{data.pendingCommands}</strong></div>
        <div><div className="settings-hint">待消费外部事件</div><strong>{data.pendingChannelEvents}</strong></div>
        <div><div className="settings-hint">运行中任务</div><strong>{data.activeRuns}</strong></div>
        <div><div className="settings-hint">后台对账中会话</div><strong>{data.reconcilingCount}</strong></div>
      </div>
    )}

    <div className="settings-surface" style={{ padding: 0, overflow: 'hidden' }}>
      {overview.isPending ? (
        <p style={{ padding: 16 }}>正在加载会话列表…</p>
      ) : !data?.conversations.length ? (
        <p style={{ padding: 16 }} className="settings-hint">当前没有活跃会话。</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {data.conversations.map(item => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 14px', borderBottom: '1px solid var(--border, rgba(128,128,128,0.16))' }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <ShieldAlert size={14} aria-hidden="true" />
                  <strong>{item.title}</strong>
                  <span className="settings-hint">[{item.role} · {item.status}]</span>
                  {item.reconciling && <span className="settings-hint">· 对账中</span>}
                  {item.pendingCommands > 0 && <span className="error">待发 {item.pendingCommands}</span>}
                  {item.activeRuns > 0 && <span className="error">运行中 {item.activeRuns}</span>}
                </div>
                <div className="settings-hint" style={{ fontSize: 12, marginTop: 2, wordBreak: 'break-all' }}>
                  PA: {item.id}{item.baId ? ` · BA: ${item.baId}` : ''} · {time(item.createdAt)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                {item.pendingCommands > 0 && (
                  <button type="button" className="secondary-button" disabled={clearPending.isPending} onClick={() => clearPending.mutate(item.id)}>
                    清空待发
                  </button>
                )}
                <button type="button" className="settings-danger" disabled={killConversation.isPending} onClick={() => killConversation.mutate(item.id)}>
                  <XCircle size={14} />强行终止
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  </section>;
}
