import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { testConfig } from './support.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-single-manager-'));
  const config = testConfig({ dataDir: dir });
  const store = new Store(dir, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); offlineActionOrigins(engine); engine.wake = () => {};
  engine.attention.save('alice', { quietStart: '00:00', quietEnd: '00:00' });
  return { dir, config, store, engine, close() { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
