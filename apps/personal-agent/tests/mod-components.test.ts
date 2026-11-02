import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { TEST_BA_URL } from './support.js';

test('component versions and drafts are local; enabling rejects conflicting edits and restore protects formats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-mod-components-')); const store = new Store(dir, { baUrl: TEST_BA_URL });
  try {
    for (const id of ['a','b']) store.saveUser({ id, name: id, avatar: null }, 'token');
    const definition = { name: '计算器', view: '()=>({html:"hello",state:{}})', stateFormat: '1', dataFormat: '1', actions: {} };
    const first = store.mods.saveComponent('a', definition);
    const instance = { id: crypto.randomUUID(), component: first.id, version: 1, title: '计算', config: {} };
    const map = store.mods.create('a', { name: '一', layout: 'columns', theme: 'light', instances: [instance] });
    const other = store.mods.create('a', { ...map.config, name: '二' });
    const view={expanded:true,activeTab:instance.id,hidden:[],order:[instance.id],sizes:{[instance.id]:100}};
    const preference=store.mods.savePreferences('a',map.id,0,view);
    assert.equal(preference.revision,1);assert.equal(store.mods.get('a',map.id).revision,1,'display preferences do not create code versions');
    assert.throws(()=>store.mods.savePreferences('a',map.id,0,view),/其他窗口/);
    assert.throws(()=>store.mods.preferences('b',map.id),/无权/);
    const hidden=store.mods.context('a',{id:map.id,revision:1,view:{...view,hidden:[instance.id]},states:{[instance.id]:{selected:['private']}}});
    assert.deepEqual(hidden.data?.states,{});assert.deepEqual((hidden.data?.mod as {instances:unknown[]}).instances,[]);

    const tabB={...instance,id:crypto.randomUUID(),title:'面板 B'};const tabs=store.mods.create('a',{...map.config,name:'页签',layout:'tabs',instances:[instance,tabB]});
    const reordered=store.mods.context('a',{id:tabs.id,revision:1,view:{...view,activeTab:undefined,order:[tabB.id,instance.id]},states:{[instance.id]:{selected:'A'},[tabB.id]:{selected:'B'}}});
    assert.deepEqual(Object.keys(reordered.data?.states as object),[tabB.id],'Context and UI use the same ordered tab fallback');
    const second = store.mods.saveComponent('a', { ...definition, view: '()=>({html:"new",state:{}})' }, first.id);
    const draft = store.mods.saveDraft('a', map.id, 1, { ...map.config, instances: [{ ...instance, version: second.version }] });
    assert.equal(store.mods.get('a', map.id).config.instances[0].version, 1);
    assert.throws(() => store.mods.component('b', first.id, 1), /无权/);
    assert.throws(() => store.mods.draft('b', draft.id), /无权/);
    assert.equal(store.mods.view('a', { id: map.id, revision: 1, draftId: draft.id, states: {} }).config.instances[0].version, 2);
    store.mods.enable('a', draft.id);
    assert.equal(store.mods.get('a', other.id).config.instances[0].version, 1);
    assert.throws(() => store.mods.enable('a', draft.id), /已被修改/);
    const incompatible = store.mods.saveComponent('a', { ...definition, stateFormat: '2' }, first.id);
    assert.throws(()=>store.mods.update('a', map.id, 2, { ...map.config, instances: [{ ...instance, version: incompatible.version }] }),/不能读取/);
    assert.equal(store.mods.get('a', map.id).revision, 2, 'incompatible update preserves the active version and state');
    assert.equal(store.mods.restore('a',map.id,2,1).config.instances[0].version,1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
