import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {ActualTrades,parseTradeCSV,tradeRows} from '../server/evaluation/trades.js';
const buy={code:'600000.SH',executedAt:'2025-09-01T09:35:00+08:00',side:'buy',quantity:100,price:10,fee:5,externalId:'broker-buy-1'};
test('actual trades preview first, import atomically, deduplicate across retries and keep owner ledgers separate after reopen',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'actual-trades-'));let store=new Store(dir);
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const a=(await store.login('admin','test-password-123')).record,b=await store.createUser(a,{username:'other',password:'test-password-123'});let ledger=new ActualTrades(store);
    const p=ledger.preview(a.id,{trades:[buy,buy]});assert.equal(p.trades.length,1);assert.equal(p.duplicates,1);assert.equal(ledger.ledger(a.id).trades.length,0);
    assert.throws(()=>ledger.confirm(b.id,p.id,'foreign-preview'),/不存在/);assert.equal(ledger.confirm(a.id,p.id,'confirm-first').inserted,1);assert.equal(ledger.confirm(a.id,p.id,'confirm-first').inserted,1);
    assert.equal(ledger.confirm(a.id,p.id,'confirm-retry').inserted,0);assert.equal(ledger.ledger(a.id).fees,5);
    assert.throws(()=>ledger.preview(a.id,{trades:[{...buy,price:11}]}),/不同内容/);
    const csv='code,executedAt,side,quantity,price,fee,externalId\r\n600000.SH,2025-09-02T10:00:00+08:00,sell,40,12,2,"broker,sell"\r\n';
    const sell=ledger.preview(a.id,{csv});ledger.confirm(a.id,sell.id,'confirm-sell');const result=ledger.ledger(a.id);
    assert.equal(result.positions[0].quantity,60);assert(Math.abs(result.positions[0].cost-603)<1e-9);assert(Math.abs(result.realizedPnl-76)<1e-9);assert.equal(result.fees,7);
    assert.throws(()=>ledger.preview(a.id,{trades:[{...buy,externalId:'oversell',executedAt:'2025-09-03T10:00:00+08:00',side:'sell',quantity:61}]}),/卖出超过/);
    assert.throws(()=>ledger.confirm(a.id,sell.id,'confirm-first'),/其他导入/);assert.equal(ledger.ledger(b.id).trades.length,0);
    // Revocation at commit rolls the whole batch back.
    const next=ledger.preview(a.id,{trades:[{...buy,externalId:'later-buy'}]});assert.throws(()=>ledger.confirm(a.id,next.id,'revoked-import',()=>{throw new Error('revoked');}));assert.equal(ledger.ledger(a.id).trades.length,2);
    store.close();store=new Store(dir);ledger=new ActualTrades(store);assert.deepEqual(ledger.ledger(a.id),result);
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
test('CSV and trade parsing reject missing fees, formula strings, malformed dates, owner injection and unclosed quotes',()=>{
  assert.throws(()=>parseTradeCSV('code,executedAt,side,quantity,price\n600000.SH,x,buy,100,10'),/CSV列/);
  assert.throws(()=>parseTradeCSV('code,executedAt,side,quantity,price,fee\n600000.SH,2025-09-01T09:35:00+08:00,buy,=1+1,10,5'),/无效/);
  assert.throws(()=>parseTradeCSV('"code'),/未闭合/);
  assert.throws(()=>tradeRows([{...buy,owner:'someone'}]),/无效/);
  assert.throws(()=>tradeRows([{...buy,executedAt:'2025-02-30T09:35:00+08:00'}]),/无效/);
  assert.throws(()=>tradeRows([{...buy,fee:-1}]),/无效/);
});
