import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { QRCodeSVG } from 'qrcode.react';
import type { FeishuBotAuthorizationAction } from '@blade-hq/agent-client';
import { api } from './api';
import { Modal } from './Modal';
import { createRequestId } from './request-id';

export function FeishuBot({ userId, assistant, onClose }: { userId: string; assistant: { id: string; title: string }; onClose: () => void }) {
  const [requestId, setRequestId] = useState(createRequestId);
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [clock, setClock] = useState(Date.now);
  const connection = useQuery({ queryKey: ['feishuBot', userId, assistant.id], queryFn: () => api.feishuBot.query({ assistantId: assistant.id }), retry: false });
  const create = useMutation({ mutationFn: () => api.createFeishuBot.mutate({ assistantId: assistant.id, requestId, timeZone }), onSuccess: () => connection.refetch() });
  const action = useMutation({ mutationFn: (value: FeishuBotAuthorizationAction) => api.authorizeFeishuBot.mutate({ assistantId: assistant.id, action: value, options: { ...(connection.data?.authorization?.attempt_id ? { attempt_id: connection.data.authorization.attempt_id } : {}) } }), onSuccess: () => connection.refetch() });
  const lifecycle = useMutation({ mutationFn: (value: 'pause' | 'resume' | 'disconnect') => {
    const input = { assistantId: assistant.id };
    return value === 'pause' ? api.pauseFeishuBot.mutate(input) : value === 'resume' ? api.resumeFeishuBot.mutate(input) : api.disconnectFeishuBot.mutate(input);
  }, onSuccess: async (_result, value) => { if (value === 'disconnect') { setRequestId(createRequestId()); create.reset(); action.reset(); } await connection.refetch(); } });
  const binding = connection.data?.binding;
  const authorization = connection.data?.authorization;
  const busy = create.isPending || action.isPending || lifecycle.isPending;
  const waiting = !!authorization?.authorization_url && ['app', 'permissions'].includes(authorization.phase);
  const expired = authorization?.phase === 'expired' || !!authorization?.expires_at && authorization.expires_at * 1000 <= Math.max(clock, Date.now());
  // Only repeat a poll whose outcome is unknown; never replay app creation or cancellation.
  const recovering = action.variables === 'poll' && !!action.error && action.error instanceof TRPCClientError
    && (!action.error.data || [408, 429, 500, 502, 503, 504].includes(action.error.data.httpStatus));
  const pollingStopped = !!authorization?.error && !authorization.error.retryable || !!action.error && !recovering;
  const authorizationURL = officialAuthorizationURL(authorization?.authorization_url);
  useEffect(() => {
    if (!waiting || expired || busy || pollingStopped) return;
    const timer = setTimeout(() => {
      setClock(Date.now());
      if (!authorization?.expires_at || authorization.expires_at * 1000 > Date.now()) action.mutate('poll');
    }, recovering ? 5000 : 1800);
    return () => clearTimeout(timer);
  }, [waiting, expired, busy, pollingStopped, recovering, authorization, action.mutate]);
  const failure = create.error ?? (recovering ? null : action.error) ?? lifecycle.error;
  return <Modal title={`飞书机器人 · ${assistant.title}`} wide dismissible={!busy} onClose={onClose}>
    <div className="assistant-bot">
      <p>这个机器人只绑定「{assistant.title}」。小 P 使用独立对话，复用你在 PA 中的全部授权。</p>
      {connection.isPending ? <p><output>正在读取机器人连接…</output></p> : connection.error && !connection.data ? <div role="alert"><p>{connection.error.message}</p><button type="button" className="secondary-button" onClick={() => void connection.refetch()}>重新读取</button></div> : binding?.connection_id && binding.status !== 'disconnected' ? <>
        <div className="assistant-bot-create">
          <strong>{authorization?.label || '飞书机器人'}</strong>
          <p><output>{binding.status === 'active' ? '已连接，可以在飞书中使用' : binding.status === 'paused' ? '已暂停接收和回复，授权仍然保留' : '尚未完成连接'}</output></p>
          {waiting && !expired && authorizationURL && <div className="assistant-bot-qr"><QRCodeSVG value={authorizationURL} size={192} marginSize={4} bgColor="#ffffff" fgColor="#000000"/><a href={authorizationURL} target="_blank" rel="noopener noreferrer">在飞书中打开连接页面</a><p>{authorization?.current_step?.message || '使用飞书扫码，按页面提示创建机器人。完成后会自动继续。'}</p></div>}
          {expired && <p>二维码已过期，请重新开始连接。</p>}
          {recovering && !expired && <p><output>暂时无法查询连接进度，正在自动重试。当前连接和二维码已保留，无需重新创建应用。</output></p>}
          {connection.error && <div role="alert"><p>暂时无法读取最新连接状态，当前连接已保留。</p><button type="button" className="secondary-button" onClick={() => void connection.refetch()}>重新读取</button></div>}
          {authorization?.error && <p role="alert">{authorization.error.message} {authorization.error.next_action}</p>}
          <div className="reset-actions">
            {binding.status === 'connecting' && <>
              <button type="button" className="primary-button" disabled={busy} onClick={() => { action.reset(); action.mutate(waiting && !expired ? 'poll' : authorization?.app_id ? 'check' : 'app'); }}>{busy ? '正在连接…' : waiting && !expired ? '重新查询连接进度' : authorization?.app_id ? '检查连接' : expired ? '重新扫码连接' : '扫码连接'}</button>
              {authorization?.app_id && !waiting && <button type="button" className="secondary-button" disabled={busy} onClick={() => action.mutate('finish')}>完成连接</button>}
            </>}
            {authorization?.app_id && !waiting && <button type="button" className="secondary-button" disabled={busy} onClick={() => { action.reset(); action.mutate('permissions'); }}>补齐机器人权限</button>}
            {binding.status !== 'connecting' && !waiting && <button type="button" className="secondary-button" disabled={busy} onClick={() => { action.reset(); action.mutate('check'); }}>重新检查连接</button>}
            {waiting && <button type="button" className="secondary-button" disabled={busy} onClick={() => action.mutate('cancel')}>取消本次扫码</button>}
            {binding.status === 'active' && <button type="button" className="secondary-button" disabled={busy} onClick={() => lifecycle.mutate('pause')}>暂停机器人</button>}
            {binding.status === 'paused' && <button type="button" className="primary-button" disabled={busy} onClick={() => lifecycle.mutate('resume')}>恢复机器人</button>}
            <button type="button" className="secondary-button" disabled={busy} onClick={() => lifecycle.mutate('disconnect')}>断开机器人</button>
          </div>
          {(binding.pendingInputs > 0 || binding.pendingOutputs > 0) && <p>待处理消息 {binding.pendingInputs} 条，待送达回复 {binding.pendingOutputs} 条。</p>}
          {binding.error && <p role="alert">{binding.error}</p>}
        </div>
        <div className="assistant-bot-guide"><strong>在群里使用</strong><p>完成连接后，在飞书群的「设置 → 群机器人 → 添加机器人」里找到这个机器人。可以添加到多个群，在群里 @它 提问或交代工作。</p><p>来自不同群的消息会标注来源，进入同一位小 P 的对话；回复、文件和追问回到各自原来的群。</p></div>
      </> : <div className="assistant-bot-create"><p>创建一个专属于这位小 P 的飞书机器人，然后按提示扫码连接。</p><button type="button" className="primary-button" disabled={create.isPending} onClick={() => create.mutate()}>{create.isPending ? '正在创建机器人…' : '创建飞书机器人'}</button></div>}
      {failure && <p className="error" role="alert">{failure.message}</p>}
    </div>
  </Modal>;
}

function officialAuthorizationURL(value?: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && ['feishu.cn', 'larksuite.com', 'larkoffice.com'].some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`)) ? url.href : null;
  } catch { return null; }
}
