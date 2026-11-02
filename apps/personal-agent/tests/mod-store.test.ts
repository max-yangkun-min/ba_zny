import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { TEST_BA_URL } from './support.js';

test('Mod revisions reject stale edits, isolate owners and preserve data on restore/reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-mods-'));
  let store = new Store(dir, { baUrl: TEST_BA_URL });
  try {
    store.saveUser({ id: 'u1', name: '一', avatar: null }, 'token');
    store.saveUser({ id: 'u2', name: '二', avatar: null }, 'token');
    const first = store.mods.create('u1', { name: '地图', layout: 'columns', theme: 'light', instances: [] });
    const second = store.mods.create('u1', { ...first.config, name: '写作' });
    assert.throws(() => store.mods.get('u2', first.id), /无权/);
    const updated = store.mods.update('u1', first.id, 1, { ...first.config, layout: 'tabs' });
    assert.equal(updated.revision, 2);
    assert.throws(() => store.mods.update('u1', first.id, 1, first.config), /已被修改/);
    assert.equal(store.mods.get('u1', second.id).revision, 1);
    assert.equal(store.mods.restore('u1', first.id, 2, 1).config.layout, 'columns');
    const dataset=store.modData.create('u1','源数据','1');
    const original=store.mods.create('u1',{...first.config,instances:[{id:randomUUID(),component:'notes',version:1,title:'笔记',config:{},dataSource:dataset.id}]});
    const copy=store.mods.copy('u1',original.id);
    assert.notEqual(copy.config.instances[0].id,original.config.instances[0].id);
    assert.notEqual(copy.config.instances[0].dataSource,dataset.id);
    assert.equal(store.mods.get('u1',original.id).revision,1);
    assert.throws(()=>store.mods.copy('u2',original.id),/无权/);
    store.mods.archive('u1', first.id, true);
    assert.equal(store.mods.get('u1', first.id).archived, true);
    store.close(); store = new Store(dir, { baUrl: TEST_BA_URL });
    assert.equal(store.mods.get('u1', first.id).revision, 3);
    assert.equal(store.mods.get('u1', second.id).config.name, '写作');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
