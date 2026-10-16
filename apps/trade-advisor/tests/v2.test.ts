import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {evaluateRecommendation} from '../server/v2-returns.js';
import {DEFAULT_ASSUMPTIONS,type Recommendation} from '../shared/v2.js';

test('V2 owner boundaries, quota reservation, cancellation, immutable versions and restart',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'trade-v2-'));
  let old=new Store(dir),s=new V2Store(old,dir);
  try{
    await old.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(old.secretFile,'utf8')});
    const admin=(await old.login('admin','test-password-123')).record;
    const a=await old.createUser(admin,{username:'first',password:'first-password-123',daily_limit:1});
    const b=await old.createUser(admin,{username:'second',password:'second-password-123'});
    assert.equal(b.daily_limit,20);
    const secret='private-test-credential';
    old.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(a.id,'https://example.invalid',s.encrypt(secret),'account',s.epoch(a.id));
    old.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(b.id,'https://example.invalid',s.encrypt(secret),'other-account',s.epoch(b.id));
    const legacyDeleteJob=s.createJob(b.id,'generate',{intent:'test fixture'},'legacy-delete-0001','model');
    assert.equal(s.decrypt(s.binding(a.id).token),secret);
    assert.ok(!s.binding(a.id).token.includes(secret));
    const original=s.version(a.id,'builtin-trend-v1');
    const draft=s.saveDraft(a.id,{...original.package,name:'Private'});
    assert.throws(()=>s.draft(b.id,draft.id),/不存在/);
    assert.throws(()=>s.publish(a.id,draft.id),/验证/);
    const j=s.createJob(a.id,'recommend',{version_id:original.id,package:original.package},'request-0001','model');
    assert.equal(s.quota(a.id).pending,1);
    assert.equal(s.createJob(a.id,'recommend',j.input,'request-0001','model').id,j.id);
    assert.throws(()=>s.createJob(a.id,'recommend',{different:true},'request-0001','model'),/标识/);
    assert.throws(()=>s.createJob(a.id,'recommend',j.input,'request-0002','model'),/额度/);
    assert.throws(()=>s.requireJob(b.id,j.id),/不存在/);
    const capability=s.capability(j.id);
    assert.equal(s.resolveCapability(capability).owner,a.id);
    assert.equal(s.finish(j.id,'canceled',null,'cancel'),true);
    assert.equal(s.finish(j.id,'completed',{picks:[]},null),false);
    assert.equal(s.requireJob(a.id,j.id).result,null);
    assert.equal(s.quota(a.id).remaining,1);
    assert.throws(()=>s.resolveCapability(capability),/无效/);
    const success=s.createJob(a.id,'recommend',j.input,'request-0003','model');
    s.finish(success.id,'completed',{picks:[],summary:'No candidates'},null);
    assert.equal(s.quota(a.id).used,1);
    assert.equal(s.version(a.id,original.id).hash,original.hash);
    const validation=s.createJob(a.id,'validate',{},'validate-0001','model');
    const cap=s.capability(validation.id);
    await old.updateUser(admin,a.id,{password:'changed-password-123'});
    assert.throws(()=>s.resolveCapability(cap),/无效/);
    s.finish(validation.id,'completed',{validated:true},null);
    assert.equal(s.requireJob(a.id,validation.id).status,'failed');
    await old.updateUser(admin,b.id,{disabled:true});
    assert.equal(s.quota(b.id,true).limit,20);
    old.close();old=new Store(dir);s=new V2Store(old,dir);
    assert.equal(s.requireJob(a.id,success.id).result.summary,'No candidates');
    assert.equal(s.events(a.id,j.id).length,2);
    old.deleteUser(admin,a.id);
    assert.equal(old.user(a.id),null);
    assert.equal((old.db.prepare('SELECT COUNT(*) n FROM v2_jobs WHERE owner=?').get(a.id) as any).n,0);
    // Original release deletes users directly; the additive trigger must preserve that behavior.
    old.db.prepare('DELETE FROM users WHERE id=?').run(b.id);
    assert.equal(old.db.prepare('SELECT id FROM v2_jobs WHERE id=?').get(legacyDeleteJob.id),undefined);
  }finally{old.close();rmSync(dir,{recursive:true,force:true});}
});

const days=['2026-10-08','2026-10-09','2026-10-12','2026-10-13','2026-10-14','2026-10-15'];
const pick=(code:string,action:'buy'|'observe'='buy')=>({code,name:code,action,reasons:[],risks:[],evidence:{}});
function rec(picks:Recommendation['picks'],position=10):Recommendation{return {summary:'test',picks,limitations:[],market_time:days[0],source:'通达信',assumptions:{...DEFAULT_ASSUMPTIONS,position}};}
const query=async(key:string):Promise<{data:any}>=>({data:key==='calendar'?days:key==='corporate_actions'?{verified:true,events:[]}:days.map(date=>({date,open:10,close:11,high:12,low:9,volume:100}))});
test('review applies two-sided cost, leaves cash, excludes observation and duplicate openings',async()=>{
  const result=await evaluateRecommendation(rec([pick('600000'),pick('600000.SH'),pick('600001','observe')]),'2026-10-08T06:30:00Z','2026-10-15',query,new Date('2026-10-15T08:00:00Z'));
  assert.equal(result.positions.length,3);
  assert.equal(result.positions[0].status,'exited');
  assert.equal(result.positions[1].reason,'同一标的不重复开仓');
  assert.equal(result.positions[2].status,'observing');
  assert.equal(result.cash,result.nav);
  assert.ok(Math.abs(result.nav-(0.9+0.1/10/1.001*11*0.999))<1e-12);
});
test('review skips positions with insufficient cash and blocks unverified corporate action coverage',async()=>{
  const result=await evaluateRecommendation(rec([pick('600000'),pick('600001')],60),'2026-10-08T06:30:00Z','2026-10-15',query,new Date('2026-10-15T08:00:00Z'));
  assert.equal(result.positions[1].reason,'可用现金不足');
  await assert.rejects(evaluateRecommendation(rec([pick('600000')]),'2026-10-08T06:30:00Z','2026-10-15',async(key)=>key==='corporate_actions'?{data:{verified:false}}:query(key),new Date('2026-10-15T08:00:00Z')),/覆盖未核实/);
});
test('review does not book an intraday close as an exit; missing exit price retains the position',async()=>{
  const value=rec([pick('600000')]);
  const intraday=await evaluateRecommendation(value,'2026-10-08T06:30:00Z','2026-10-15',query,new Date('2026-10-15T06:30:00Z'));
  assert.equal(intraday.positions[0].status,'holding');
  assert.match(intraday.positions[0].reason,/尚未收盘/);
  assert.ok(Math.abs(intraday.nav-(0.9+0.1/10/1.001*11))<1e-12);
  const missing=await evaluateRecommendation(value,'2026-10-08T06:30:00Z','2026-10-15',async key=>key==='daily'?{data:(await query(key)).data.filter((bar:any)=>bar.date!=='2026-10-15')}:query(key),new Date('2026-10-15T08:00:00Z'));
  assert.equal(missing.positions[0].status,'exit_unfilled');
  assert.match(missing.positions[0].reason,/缺价/);
});

test('Same-day review preserves observe/avoid and waiting buys without unnecessary price or action requests',async()=>{
 const value=rec([pick('600000','observe'),{...pick('600001'),action:'avoid'},pick('600002')]);const calls:string[]=[];
 const result=await evaluateRecommendation(value,'2026-10-08T06:30:00Z','2026-10-08',async key=>{calls.push(key);return query(key);},new Date('2026-10-08T08:00:00Z'));
 assert.deepEqual(calls,['calendar']);assert.deepEqual(result.positions.map(p=>p.status),['observing','avoided','waiting']);assert.equal(result.cash_pct,100);assert.equal(result.nav,1);assert.equal(result.benchmark,null);assert.equal(result.counts.filled,0);assert.equal(result.data_evidence.length,1);
});

test('Observation price changes never enter portfolio returns; future dates are rejected',async()=>{
 const value=rec([pick('600000','observe')]);const result=await evaluateRecommendation(value,'2026-10-08T06:30:00Z','2026-10-15',query,new Date('2026-10-15T08:00:00Z'));
 assert.equal(result.positions[0].price_change_pct,0);assert.equal(result.positions[0].return_pct,null);assert.equal(result.return_pct,0);assert.match(result.explanation,/观察或规避/);
 await assert.rejects(evaluateRecommendation(value,'2026-10-08T06:30:00Z','2026-10-16',query,new Date('2026-10-15T08:00:00Z')),/评估日期/);
 const close={...rec([pick('600000')]),assumptions:{...DEFAULT_ASSUMPTIONS,entry:'close' as const}};const calls:string[]=[];
 const waiting=await evaluateRecommendation(close,'2026-10-08T06:30:00Z','2026-10-09',async key=>{calls.push(key);return query(key);},new Date('2026-10-09T06:30:00Z'));
 assert.equal(waiting.positions[0].status,'waiting');assert.deepEqual(calls,['calendar']);
});
