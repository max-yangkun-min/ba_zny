import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, LoaderCircle } from 'lucide-react';
import { desktop, type DesktopUpdateStatus } from './Desktop';

export function DesktopUpdateButton({ status }: { status?: DesktopUpdateStatus }) {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  if (!desktop?.isWindows || !status?.available) return null;
  const ready = status.state === 'ready';
  const downloading = status.state === 'downloading';
  const checking = status.state === 'checking';
  const title = error || (ready ? `有新版本可用${status.nextVersion ? ` · ${status.nextVersion}` : ''}，点击确认更新`
    : downloading ? `正在后台下载更新${status.percent === undefined ? '' : ` ${status.percent}%`}`
    : checking ? '正在检查更新' : status.state === 'error' ? '更新暂未完成，点击重试' : status.state === 'current' ? '已是最新版本，点击重新检查' : '检查客户端更新');
  const request = async () => {
    setPending(true); setError('');
    try {
      if (desktop!.requestUpdate) await desktop!.requestUpdate();
      else await desktop!.openSettings();
    } catch { setError('暂时无法打开更新，请在客户端设置中重试。'); }
    finally { setPending(false); void client.invalidateQueries({ queryKey: ['desktop-status'] }); }
  };
  return <div className="rail-update" data-ready={ready}>
    <button type="button" className="rail-update-button" data-ready={ready} title={title} aria-label={title} aria-busy={pending || downloading || checking} disabled={pending || downloading || checking} onClick={() => { void request(); }}>
      {downloading || checking ? <LoaderCircle size={19} className="spin" aria-hidden="true" /> : <ArrowDownToLine size={19} aria-hidden="true" />}
      <span>{downloading && status.percent !== undefined ? `${status.percent}%` : '更新'}</span>
      {ready && <i className="rail-update-dot" aria-hidden="true" />}
    </button>
    {ready && <span className="rail-update-hint">有新版本可用</span>}
    {error && <span className="rail-update-error" role="alert">{error}</span>}
  </div>;
}
