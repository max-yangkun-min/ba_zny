import { z } from 'zod';
import type { Store } from './store.js';

export const PROACTIVE_TIME_ZONE = 'Asia/Shanghai';
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const proactivePreferences = z.object({
  quietStart: clockTime.default('00:00'), quietEnd: clockTime.default('08:00'),
}).strict();
export const proactiveInterval = z.object({ intervalMinutes: z.number().int().min(30).max(1440) }).strict();
export const PROACTIVE_INTERVAL = 120 * 60_000;
export class ProactiveSettings {
  constructor(private store: Store) {}
  interval() { return this.store.get<{ interval_minutes: number }>('SELECT interval_minutes FROM proactive_settings WHERE id=1')!.interval_minutes; }
  configure(intervalMinutes: number) {
    proactiveInterval.parse({ intervalMinutes });
    this.store.transaction(() => {
      const delta = (intervalMinutes - this.interval()) * 60_000;
      this.store.run('UPDATE proactive_settings SET interval_minutes=? WHERE id=1', intervalMinutes);
      this.store.run('UPDATE proactive_state SET next_at=next_at+?', delta);
    });
    return { intervalMinutes };
  }
  preferences(owner: string): z.output<typeof proactivePreferences> {
    const row = this.store.get<{ value: string }>('SELECT value FROM proactive_preferences WHERE owner=?', owner);
    const saved = row ? JSON.parse(row.value) : {};
    return proactivePreferences.parse({ quietStart: saved.quietStart, quietEnd: saved.quietEnd });
  }
  save(owner: string, input: z.input<typeof proactivePreferences>) {
    const value = proactivePreferences.parse(input);
    this.store.run('INSERT INTO proactive_preferences(owner,value) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET value=excluded.value', owner, JSON.stringify(value));
    return this.preferences(owner)!;
  }
  allowed(owner: string, at: number) {
    const prefs = this.preferences(owner);
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: PROACTIVE_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const local = `${parts.find(p => p.type === 'hour')!.value}:${parts.find(p => p.type === 'minute')!.value}`;
    const { quietStart: start, quietEnd: end } = prefs;
    return start === end || !(start < end ? local >= start && local < end : local >= start || local < end);
  }
}
