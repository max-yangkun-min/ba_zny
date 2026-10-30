import { useQuery } from '@tanstack/react-query';
import { Monitor, Smartphone } from 'lucide-react';
import { api } from './api';
import type { Device } from '../server/devices';

function lastSeen(value: string | null) {
  if (!value) return '离线';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '离线' : `最后连接：${date.toLocaleString('zh-CN')}`;
}

export function Devices() {
  const query = useQuery({ queryKey: ['devices'], queryFn: () => api.devices.query(), refetchInterval: 10000 });
  if (query.isPending) return <p className="muted" role="status">正在读取设备…</p>;
  if (query.error) return <p className="error" role="alert">设备状态暂时无法更新。<button type="button" onClick={() => void query.refetch()}>重试</button></p>;
  const { devices, unavailable } = query.data;
  return <section aria-label="已连接的设备">
    <p className="settings-hint">已连接到 Blade 的电脑和手机，状态每 10 秒自动更新。</p>
    {unavailable.length > 0 && <p className="error" role="alert">{unavailable.map(kind => kind === 'computer' ? '电脑' : '手机').join('和')}状态暂时无法读取。<button type="button" onClick={() => void query.refetch()}>重试</button></p>}
    {devices.length === 0 && unavailable.length === 0 && <p className="muted">还没有连接的设备。</p>}
    {[true, false].map(online => {
      const rows = devices.filter(device => device.online === online);
      return rows.length > 0 && <section key={String(online)} aria-label={online ? '在线设备' : '离线设备'}>
        <h3 className="settings-group-title">{online ? '在线设备' : '离线设备'} · {rows.length}</h3>
        <ul className="settings-surface settings-devices">{rows.map((device: Device) => {
          const Icon = device.kind === 'computer' ? Monitor : Smartphone;
          return <li key={`${device.kind}:${device.id}`}><Icon size={20} aria-hidden="true" /><div><p>{device.label}</p><p className="muted">{device.kind === 'computer' ? '电脑' : '手机'} · {online ? '在线' : lastSeen(device.lastSeenAt)}</p></div><span className={`device-dot ${online ? 'online' : ''}`} aria-hidden="true" /></li>;
        })}</ul>
      </section>;
    })}
  </section>;
}
