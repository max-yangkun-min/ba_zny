import test from 'node:test';
import assert from 'node:assert/strict';
import {formatInputTime, freezeInputTime, inputTimeZone} from '../server/input-time.js';

test('输入日期按来源时区跨午夜，保留原输入时间而非后续执行时间', () => {
  const stamp='2026-11-02T16:05:00.000Z';
  const shanghai=formatInputTime(stamp,'Asia/Shanghai'),losAngeles=formatInputTime(stamp,'America/Los_Angeles');
  assert.equal(shanghai.localDate,'2026-11-03'); assert.match(shanghai.localTime,/2026-11-03 00:05:00/);
  assert.equal(losAngeles.localDate,'2026-11-02'); assert.match(losAngeles.localTime,/2026-11-02 08:05:00/);
  assert.deepEqual(freezeInputTime('Asia/Shanghai',stamp),{receivedAt:stamp,timeZone:'Asia/Shanghai',localDate:'2026-11-03'});
  assert.equal(formatInputTime('2026-12-31T16:00:00.000Z','Asia/Shanghai').localDate,'2027-01-01');
  assert.match(formatInputTime('2026-03-08T07:00:00.000Z','America/New_York').localTime,/2026-03-08 03:00:00/);
  assert.equal(inputTimeZone.safeParse('not-a-timezone').success,false);
});

import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {createRouter} from '../server/router.js';
import {testConfig} from './support.js';

test('发送重试沿用第一次保存的输入时间与时区，非法时区在入库前拒绝', async () => {
  const dir=mkdtempSync(join(tmpdir(),'pa-input-time-')),config=testConfig({dataDir:dir}),store=new Store(dir,config),engine=new Engine(store,config);engine.wake=()=>{};
  try {
    store.saveUser({id:'alice',name:'Alice',avatar:null},'token');const api=createRouter(engine).createCaller({owner:'alice',engine});
    const input={requestId:crypto.randomUUID(),content:'今天记一笔',timeZone:'Asia/Shanghai'};await api.send(input);
    const original=store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='user'")!.payload;
    const parsed=JSON.parse(original);
    assert.equal(parsed.timeZone,'Asia/Shanghai');
    assert.equal(typeof parsed.receivedAt,'string');
    assert.equal(parsed.contextAttachments.some((c:{id:string})=>c.id==='pa:input-time'),false);
    await api.send({...input,timeZone:'America/Los_Angeles'});
    assert.equal(store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='user'")!.payload,original);
    await assert.rejects(api.send({...input,requestId:crypto.randomUUID(),timeZone:'not-a-timezone'}),/时区无效/);
    assert.equal(store.get<{n:number}>("SELECT count(*) AS n FROM commands WHERE kind='user'")!.n,1);
  } finally {engine.close();store.close();rmSync(dir,{recursive:true,force:true});}
});
