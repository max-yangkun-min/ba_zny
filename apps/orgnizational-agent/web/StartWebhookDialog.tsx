import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

export function StartWebhookDialog({ workbenchId, stageName, onClose }: { workbenchId: string; stageName?: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const integration = useQuery({ queryKey: ['workbench', 'integration', workbenchId], queryFn: () => api.workbench.integration.query({ id: workbenchId }) });
  const rotate = useMutation({
    mutationFn: () => api.workbench.rotateToken.mutate({ id: workbenchId }),
    onSuccess: result => {
      queryClient.setQueryData(['workbench', 'integration', workbenchId], result.info);
      void queryClient.invalidateQueries({ queryKey: ['workbench', 'pa', workbenchId] });
      setCopied(false);
      const { failed } = result.paSync;
      setError(failed.length ? `Token 已刷新，但有 ${failed.length} 位成员的助手同步失败：${failed.map(item => item.error).join('；')}` : '');
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '生成 Webhook 失败'),
  });
  const url = integration.data?.startUrl ?? '';
  const copy = async () => {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); }
  };
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal start-hook-modal" onClick={event => event.stopPropagation()}>
        <div className="modal-hd"><div><h2>发起任务 Webhook</h2><p>外部数据来源统一从这里进入；不需要为“发起”单独加阶段或连接器。</p></div><button className="close" onClick={onClose}>×</button></div>
        <div className="start-hook-body">
          <p>外部系统向这个 URL POST JSON，就发起一次工作，并进入「{stageName ?? '入口步骤'}」。JSON 会作为本次工作的输入。</p>
          {url ? (
            <div className="int-url"><input readOnly value={url} onFocus={event => event.currentTarget.select()} /><button className="btn sm" onClick={() => void copy()}>{copied ? '已复制' : '复制'}</button></div>
          ) : <p className="int-empty">还没有生成发起 Webhook。</p>}
          <p className="int-note">这是工作台固定入口；换 Token 后旧 URL 立即失效。</p>
          {error ? <div className="login-error">{error}</div> : null}
        </div>
        <div className="modal-ft"><span>外部数据来源 · 固定节点</span><div><button className="btn" disabled={rotate.isPending} onClick={() => rotate.mutate()}>{rotate.isPending ? '刷新中…' : url ? '刷新 Token' : '生成 Token'}</button><button className="btn pri" onClick={onClose}>完成</button></div></div>
      </div>
    </div>
  );
}
