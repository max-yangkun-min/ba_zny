import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { testConfig } from './support.js';

test('ordinary stored user messages do not attest owner input without authenticated owner session', () => {
 const dir=mkdtempSync(join(tmpdir(),'pa-owner-origin-'));const store=new Store(dir,testConfig({dataDir:dir}));
 try {
  store.saveUser({id:'owner',name:'Owner',avatar:null},'raw-old-pat');
  const legacy=store.login('owner');
  const verified=store.login('owner','owner',true);
  store.saveUser({id:'parent',name:'Parent',avatar:null},'parent-token');
  const child=store.login('owner','parent');
  store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.new');
  assert.equal(store.loginVerified(legacy),false);assert.equal(store.loginVerified(child),false);assert.equal(store.loginVerified(verified),true);
  assert.equal(store.loginActor(child),'parent');
  const main=store.main('owner');const message=store.insertMessage('owner','user','send mail',[]);
  const command=store.command('owner',main.id,'user',{content:'send mail',messageId:message});
  assert.equal(store.origins.snapshots('owner',command)[0].kind,'external');
 } finally {store.close();rmSync(dir,{recursive:true,force:true})}
});
