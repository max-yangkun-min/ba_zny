import { z } from 'zod';
import type { Store } from './store.js';

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const proactivePreferences = z.object({
  timeZone: z.string().max(100).refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; } }, '请选择有效时区'),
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
  preferences(owner: string): z.output<typeof proactivePreferences> | null {
    const row = this.store.get<{ value: string }>('SELECT value FROM proactive_preferences WHERE owner=?', owner);
    return row ? JSON.parse(row.value) : null;
  }
  save(owner: string, input: z.input<typeof proactivePreferences>, initialize = false) {
    const value = proactivePreferences.parse(input);
    this.store.run(initialize ? 'INSERT OR IGNORE INTO proactive_preferences(owner,value) VALUES(?,?)' : 'INSERT INTO proactive_preferences(owner,value) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET value=excluded.value', owner, JSON.stringify(value));
    return this.preferences(owner)!;
  }
  allowed(owner: string, at: number) {
    const prefs = this.preferences(owner);
    // Until the browser supplies a time zone, do not guess the user's local night.
    if (!prefs) return false;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: prefs.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const local = `${parts.find(p => p.type === 'hour')!.value}:${parts.find(p => p.type === 'minute')!.value}`;
    const { quietStart: start, quietEnd: end } = prefs;
    return start === end || !(start < end ? local >= start && local < end : local >= start || local < end);
  }
}
