import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { TEST_BA_URL } from './support.js';

test('UI/Agent actions share durable receipts; preview, permissions, conflicts and old source stay isolated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-mod-data-')); let store = new Store(dir, { baUrl: TEST_BA_URL });
  try {
    for (const id of ['a','b']) store.saveUser({ id, name: id, avatar: null }, 'token');
    const dataset = store.modData.create('a', '待办');
    const component = store.mods.saveComponent('a', { name: '待办', view: '()=>({html:"todo",state:{}})', stateFormat: '1', dataFormat: '1', actions: {
      add: { write: true, description: '', code: '({args,data})=>({result:{key:args.key},changes:[{op:"put",collection:"todos",key:args.key,value:{text:args.text}}]})' },
      malformed: {write:true,description:'',code:'()=>({put:[{collection:"todos",key:"silently-lost",value:1}],result:{saved:true}})'},
      bad: { write: false, description: '', code: '()=>({changes:[{op:"put",collection:"todos",key:"bad",value:1}]})' },
    } });
    const instance = { id: crypto.randomUUID(), component: component.id, version: 1, title: '待办', config: {}, dataSource: dataset.id };
    const mod = store.mods.create('a', { name: '待办', layout: 'columns', theme: 'light', instances: [instance] });
    const binding = { modId: mod.id, revision: 1, instanceId: instance.id };
    const input = { binding, action: 'add', args: { key: 'one', text: '真实记录' }, requestId: crypto.randomUUID() };
    const [first, repeated] = await Promise.all([store.modData.invoke('a', input), store.modData.invoke('a', input)]);
    assert.deepEqual(first, repeated);
    assert.equal(store.modData.snapshot('a', binding).revision, 1);
    await assert.rejects(store.modData.invoke('a', { ...input, args: { key: 'two' } }), /另一业务动作/);
    await assert.rejects(store.modData.invoke('b', input), /无权/);
    await assert.rejects(store.modData.invoke('a', { ...input, action: 'bad', requestId: crypto.randomUUID() }), /写入权限/);
    await assert.rejects(store.modData.invoke('a', { ...input, requestId: crypto.randomUUID(), expectedRevision: 0 }), /已变化/);
    await assert.rejects(store.modData.invoke('a',{...input,action:'malformed',requestId:crypto.randomUUID()}),/Unrecognized key/);
    assert.equal(store.modData.snapshot('a',binding).revision,1,'unknown write shape cannot return a success receipt');
    const draft = store.mods.saveDraft('a', mod.id, 1, mod.config);
    const previewBinding = { ...binding, draftId: draft.id };
    assert.equal(Object.keys(store.modData.snapshot('a', previewBinding).records).length, 0);
    await store.modData.invoke('a', { ...input, binding: previewBinding, args: { key: 'test', text: '预览' }, requestId: crypto.randomUUID() });
    assert.deepEqual(Object.keys(store.modData.snapshot('a', binding).records.todos), ['one']);
    store.mods.update('a', mod.id, 1, { ...mod.config, layout: 'tabs' });
    await store.modData.invoke('a', { ...input, args: { key: 'old', text: '原来源' }, requestId: crypto.randomUUID() });
    store.close(); store = new Store(dir, { baUrl: TEST_BA_URL });
    assert.deepEqual(await store.modData.invoke('a', input), first, 'lost ACK after restart returns original receipt');
    assert.equal(store.modData.snapshot('a', binding).revision, 2);
    const accepted=store.modData.invoke('a',{...input,args:{key:'accepted',text:'已接受动作'},requestId:crypto.randomUUID()});
    store.mods.archive('a',mod.id,true);
    await accepted;
    assert.deepEqual(store.modData.read('a',dataset.id).records.todos.accepted,{text:'已接受动作'},'archiving does not cancel an accepted action');
    await assert.rejects(store.modData.invoke('a',{...input,requestId:crypto.randomUUID()}),/归档/);
    store.mods.archive('a',mod.id,false);

    store.mods.update('a', mod.id, 2, { ...mod.config, instances: [] });
    await assert.rejects(store.modData.invoke('a', { ...input, requestId: crypto.randomUUID() }), /已卸载/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
