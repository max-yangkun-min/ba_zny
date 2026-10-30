import type { BladeClient } from '@blade-hq/agent-client';

export type Device = { id: string; kind: 'computer' | 'phone'; label: string; online: boolean; lastSeenAt: string | null };

export async function listDevices(client: BladeClient) {
  const [computers, phones] = await Promise.allSettled([client.computers.listAccount(), client.phones.listAccount()]);
  const devices: Device[] = [];
  const unavailable: Device['kind'][] = [];
  if (computers.status === 'fulfilled') {
    devices.push(...computers.value.computers.map(device => ({ id: device.id, kind: 'computer' as const, label: device.label || device.hostname || '电脑', online: device.online, lastSeenAt: device.last_seen_at ?? null })));
  } else unavailable.push('computer');
  if (phones.status === 'fulfilled') {
    devices.push(...phones.value.phones.map(device => ({ id: device.id, kind: 'phone' as const, label: device.label || device.model || '手机', online: device.online, lastSeenAt: device.last_seen_at ?? null })));
  } else unavailable.push('phone');
  return { devices, unavailable };
}
