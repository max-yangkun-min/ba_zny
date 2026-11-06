import { useMutation } from '@tanstack/react-query';
import { api } from './api';

export function ConnectorGuideAction({ name }: { name: string }) {
  const restart = useMutation({ mutationFn: () => api.restartConnectorGuide.mutate({ name }) });
  return <span className="connector-guide-action">
    <button type="button" className="settings-link" disabled={restart.isPending} onClick={() => restart.mutate()}>{restart.isPending ? '正在准备…' : '重新设置'}</button>
    {restart.isSuccess && <output>已安排，请回到主会话继续。</output>}
    {restart.error && <span className="error" role="alert">{restart.error.message}</span>}
  </span>;
}
