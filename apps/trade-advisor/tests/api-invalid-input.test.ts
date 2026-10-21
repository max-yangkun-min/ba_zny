import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';

test('missing and non-string object IDs or publish request IDs fail before SQLite and upstream calls',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'invalid-api-'));
  const state=await createApp(directory,{startWorkers:false,marketProviders:[],clientFactory:()=>{throw new Error('Unexpected model access');}});
  try{
    seedAdmin(state.store);
    const user=await fixtureLogin(state.store,'admin');
    const headers={authorization:'Bearer '+user.token};
    for(const [url,key] of [['/api/strategies/validate','version_id'],['/api/subscriptions','version_id'],['/api/runs','version_id'],['/api/reviews','recommendation_id'],['/api/reviews/analyze','recommendation_id'],['/api/workspace/strategies/missing/publish','requestId']]){
      for(const invalid of [undefined,null,{},42,'']){
        const response=await state.app.inject({method:'POST',url,headers,payload:invalid===undefined?{}:{[key]:invalid}});
        assert.equal(response.statusCode,url.startsWith('/api/workspace/')?422:410,`${url}: ${JSON.stringify(invalid)}: ${response.body}`);
      }
    }
    assert.equal(state.v2.store.jobs(user.record.id).length,0);
  }finally{await state.app.close();await rm(directory,{recursive:true,force:true});}
});
