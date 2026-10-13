import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.js';

test('SQLite initializes once, preserves ownership and enforces user/strategy permissions',async () => {
  const directory = mkdtempSync(join(tmpdir(),'trade-advisor-test-'));
  const {app,store} = await createApp(directory);
  const request = async (method: any,url:string,payload?:any,token?:string) => {
    const response = await app.inject({method,url,payload,headers:token ? {authorization:`Bearer ${token}`} : {}});
    return {status:response.statusCode,body:response.json()};
  };
  try {
    assert.equal((await request('GET','/api/records/holdings')).status,401);
    assert.equal((await request('POST','/api/app/bootstrap',{username:'admin',password:'test-password-123',secret:'wrong'})).status,403);
    assert.equal((await request('POST','/api/app/bootstrap',{username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')})).status,200);
    assert.equal((await request('POST','/api/app/bootstrap',{})).status,403);
    const admin = (await request('POST','/api/auth/login',{username:'admin',password:'test-password-123'})).body;
    assert.equal((await request('POST','/api/auth/login',{username:'admin',password:'wrong'})).status,401);
    const create = (username:string) => request('POST','/api/records/users',{username,password:'user-password-123'},admin.token);
    const first = (await create('first')).body; const second = (await create('second')).body;
    assert.equal((await create('first')).status,400);
    const login = async (username:string) => (await request('POST','/api/auth/login',{username,password:'user-password-123'})).body.token;
    const one = await login('first'); const two = await login('second');
    const saved = await request('POST','/api/records/recommendations',{owner:second.id,date:'2026-10-13',picks:'[{"code":"600519","gap_prob":72}]'},one);
    assert.equal(saved.status,200); assert.equal(saved.body.owner,first.id); assert.equal(saved.body.picks[0].gap_prob,72);
    assert.deepEqual((await request('GET','/api/records/recommendations',undefined,two)).body,[]);
    assert.equal((await request('PATCH',`/api/records/recommendations/${saved.body.id}`,{summary:'steal'},two)).status,404);
    assert.equal((await request('DELETE',`/api/records/recommendations/${saved.body.id}`,undefined,two)).status,404);
    assert.equal((await request('POST','/api/records/skills',{name:'private-edit'},one)).status,403);
    const skill = (await request('POST','/api/records/skills',{name:'stock-gap-up',file_markdown:'用户编辑过的分析正文'},admin.token)).body;
    assert.equal((await request('GET','/api/records/skills',undefined,one)).body[0].file_markdown,skill.file_markdown);
    assert.equal((await request('PATCH',`/api/records/users/${admin.record.id}`,{disabled:true},admin.token)).status,403);
    await request('PATCH',`/api/records/users/${first.id}`,{password:'reset-password-123'},admin.token);
    assert.equal((await request('GET','/api/auth/me',undefined,one)).status,401);
    await request('PATCH',`/api/records/users/${second.id}`,{disabled:true},admin.token);
    assert.equal((await request('GET','/api/auth/me',undefined,two)).status,401);
    assert.equal((await app.inject({method:'POST',url:'/api/auth/login',headers:{origin:'https://wrong.example'},payload:{username:'admin',password:'test-password-123'}})).statusCode,403);
    // Reopen with the same data: no schema reset and login remains valid.
    await app.close();
    const reopened = await createApp(directory);
    try {assert.equal(reopened.store.needsBootstrap(),false);assert.equal(reopened.store.authenticate(admin.token).username,'admin');assert.equal(reopened.store.list(reopened.store.user(first.id)!,'recommendations').length,1);} finally {await reopened.app.close();}
  } finally {await app.close();rmSync(directory,{recursive:true,force:true});}
});
