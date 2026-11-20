import { z } from 'zod';
import type { Store } from './store.js';
import type { ContextAttachment } from '@blade-hq/agent-client';

export const INPUT_TIME_CONTEXT_ID = 'pa:input-time';
export const inputTimeZone = z.string().min(1).max(100).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}, '时区无效');

export function formatInputTime(receivedAt: string, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(receivedAt)).map(part => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  return { localDate, localTime: `${localDate} ${parts.hour}:${parts.minute}:${parts.second}（${timeZone}）` };
}

export interface FrozenInputTime {
  receivedAt: string;
  timeZone: string;
  localDate: string;
}

export function freezeInputTime(timeZone = 'UTC', receivedAt = new Date().toISOString()): FrozenInputTime {
  const { localDate } = formatInputTime(receivedAt, timeZone);
  return { receivedAt, timeZone, localDate };
}

export function resolveInputTime(
  payload: { receivedAt?: unknown; timeZone?: unknown; contextAttachments?: ContextAttachment[] },
  fallbackCreatedAt?: string,
  defaultTimeZone = 'UTC',
): { receivedAt?: string; timeZone: string } {
  const legacy = payload.contextAttachments?.find(item => item.id === INPUT_TIME_CONTEXT_ID)?.data as { receivedAt?: unknown; timeZone?: unknown } | undefined;
  const receivedAt = typeof payload.receivedAt === 'string' && payload.receivedAt
    ? payload.receivedAt
    : typeof legacy?.receivedAt === 'string' && legacy.receivedAt
      ? legacy.receivedAt
      : fallbackCreatedAt;
  const timeZone = typeof payload.timeZone === 'string' && payload.timeZone
    ? payload.timeZone
    : typeof legacy?.timeZone === 'string' && legacy.timeZone
      ? legacy.timeZone
      : defaultTimeZone;
  return { ...(receivedAt ? { receivedAt } : {}), timeZone };
}

/** Reuse the owner's persisted input timezone for Feishu, which carries none. */
export function ownerInputTimeZone(store: Store, owner: string): string {
  const latest=store.get<{time_zone:string}>("SELECT json_extract(payload,'$.timeZone') AS time_zone FROM commands WHERE owner=? AND kind IN ('user','answer') AND json_extract(payload,'$.ownerInput')=1 AND json_type(payload,'$.timeZone')='text' ORDER BY rowid DESC LIMIT 1",owner);
  const zone=inputTimeZone.safeParse(latest?.time_zone);
  return zone.success ? zone.data : 'Asia/Shanghai';
}
