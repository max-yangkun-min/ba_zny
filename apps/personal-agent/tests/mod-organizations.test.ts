import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { TEST_BA_URL } from './support.js';

test('single-use invitations, fixed copies, explicit read/write sharing and membership revocation', async () => {
  const dir=mkdtempSync(join(tmpdir(),'pa-mod-org-')); const store=new Store(dir,{baUrl:TEST_BA_URL});
  try {
    for(const id of ['a','b','c'])store.saveUser({id,name:id,avatar:null},'token');
    const org=store.organizations.create('a','演示团队'); const invite=store.organizations.invite('a',org.id);
    assert.ok(!JSON.stringify(store.all('SELECT * FROM mod_organization_invites')).includes(invite.token));
    store.organizations.accept('b',invite.token);
    assert.throws(()=>store.organizations.accept('c',invite.token),/已使用/);
    assert.throws(()=>store.organizations.invite('b',org.id),/无权/);
    const shared=store.modData.create('a','共享清单');const privateData=store.modData.create('a','个人清单');
    const component=store.mods.saveComponent('a',{name:'清单',stateFormat:'1',dataFormat:'1',view:'()=>({html:"list",state:{}})',actions:{
      add:{write:true,description:'',code:'({args})=>({changes:[{op:"put",collection:"list",key:args.id,value:args.text}],result:{ok:true}})'},
    }});
    const first={id:crypto.randomUUID(),component:component.id,version:1,title:'共享',config:{},dataSource:shared.id};
    const second={...first,id:crypto.randomUUID(),title:'个人',dataSource:privateData.id};
    const mod=store.mods.create('a',{name:'组织清单',layout:'columns',theme:'light',instances:[first,second]});
    const publication=store.organizations.publish('a',org.id,mod.id,[{id:shared.id,writable:false}]);
    const installed=store.organizations.install('b',publication.id);
    assert.notEqual(installed.id,mod.id);assert.notEqual(installed.config.instances[0].id,first.id);
    assert.equal(installed.config.instances[0].dataSource,shared.id);
    assert.notEqual(installed.config.instances[1].dataSource,privateData.id);
    assert.throws(()=>store.modData.access('b',privateData.id),/无权/);
    const binding={modId:installed.id,revision:1,instanceId:installed.config.instances[0].id};
    const input={binding,action:'add',args:{id:'one',text:'共同数据'},requestId:crypto.randomUUID()};
    await assert.rejects(store.modData.invoke('b',input),/无权/);
    store.organizations.share('a',org.id,shared.id,true);
    const cursors={a:store.cursor('a'),b:store.cursor('b'),c:store.cursor('c')};
    await store.modData.invoke('b',input);
    assert.ok(store.cursor('a')>cursors.a,'shared write notifies dataset owner');assert.ok(store.cursor('b')>cursors.b);assert.equal(store.cursor('c'),cursors.c,'unrelated user gets no dataset event');
    const preview=store.mods.saveDraft('b',installed.id,1,installed.config);const ownerCursor=store.cursor('a');
    await store.modData.invoke('b',{...input,binding:{...binding,draftId:preview.id},requestId:crypto.randomUUID()});assert.equal(store.cursor('a'),ownerCursor,'preview edits notify only their owner');
    assert.equal(store.modData.read('a',shared.id).records.list.one,'共同数据');
    store.mods.update('a',mod.id,1,{...mod.config,name:'新组织版本'});
    assert.equal(store.mods.get('b',installed.id).config.name,'组织清单','publishing source changes do not overwrite installed work');
    const inFlight=store.modData.invoke('b',{...input,args:{id:'late',text:'不得写入'},requestId:crypto.randomUUID()});
    store.organizations.membership('a',org.id,'b',null);
    await assert.rejects(inFlight,/无权/);
    assert.throws(()=>store.organizations.accept('b',invite.token),/无权/);
    assert.throws(()=>store.modData.snapshot('b',binding),/无权/);
    assert.deepEqual(Object.keys(store.modData.read('a',shared.id).records.list),['one']);
    assert.throws(()=>store.organizations.membership('a',org.id,'a',null),/另一位管理员/);
    const revoked=store.organizations.invite('a',org.id);store.organizations.revokeInvite('a',org.id,revoked.id);
    assert.throws(()=>store.organizations.accept('c',revoked.token),/无效/);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
