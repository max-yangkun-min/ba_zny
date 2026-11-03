import { z } from 'zod';
import type { Store } from './store.js';

export const ATTENTION_TIME_ZONE = 'Asia/Shanghai';
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const attentionPreferences = z.object({
  quietStart: clockTime.default('00:00'), quietEnd: clockTime.default('08:00'),
}).strict();
export const attentionInterval = z.object({ intervalMinutes: z.number().int().min(10).max(1440) }).strict();
export const ATTENTION_INTERVAL = 120 * 60_000;
export class AttentionSettings {
  constructor(private store: Store) {}
  interval() { return this.store.get<{ interval_minutes: number }>('SELECT interval_minutes FROM attention_settings WHERE id=1')!.interval_minutes; }
  configure(intervalMinutes: number) {
    attentionInterval.parse({ intervalMinutes });
    this.store.transaction(() => {
      const delta = intervalMinutes - this.interval();
      this.store.run("UPDATE schedules SET next_at=strftime('%Y-%m-%dT%H:%M:%fZ',next_at,? || ' minutes'),dueAt=strftime('%Y-%m-%dT%H:%M:%fZ',dueAt,? || ' minutes') WHERE enabled=1 AND next_at IS NOT NULL AND json_extract(workRefs,'$.fallback')=1", delta, delta);
      this.store.run('UPDATE attention_settings SET interval_minutes=? WHERE id=1', intervalMinutes);
    });
    return { intervalMinutes };
  }
  preferences(owner: string): z.output<typeof attentionPreferences> {
    const row = this.store.get<{ value: string }>('SELECT value FROM attention_preferences WHERE owner=?', owner);
    const saved = row ? JSON.parse(row.value) : {};
    return attentionPreferences.parse({ quietStart: saved.quietStart, quietEnd: saved.quietEnd });
  }
  save(owner: string, input: z.input<typeof attentionPreferences>) {
    const value = attentionPreferences.parse(input);
    this.store.run('INSERT INTO attention_preferences(owner,value) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET value=excluded.value', owner, JSON.stringify(value));
    return this.preferences(owner)!;
  }
  allowed(owner: string, at: number) {
    const prefs = this.preferences(owner);
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: ATTENTION_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const local = `${parts.find(p => p.type === 'hour')!.value}:${parts.find(p => p.type === 'minute')!.value}`;
    const { quietStart: start, quietEnd: end } = prefs;
    return start === end || !(start < end ? local >= start && local < end : local >= start || local < end);
  }
}
