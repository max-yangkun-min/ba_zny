import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SERVER_URL, defaults, readSettings, writeSettings } from './settings';

describe('desktop preferences', () => {
  it('defaults to automatic connection and updates, and preserves every opt-out across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-settings-'));
    const path = join(dir, 'settings.json');
    try {
      expect(readSettings(path)).toMatchObject({ serverUrl: DEFAULT_SERVER_URL, autoConnect: true, autoUpdate: true, paused: false, autoStartConfigured: false });
      expect(readSettings(path)).toEqual(defaults);
      const saved = { ...defaults, autoConnect: false, autoUpdate: false, paused: true, autoStartConfigured: true };
      writeSettings(path, saved);
      expect(readSettings(path)).toEqual(saved);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
