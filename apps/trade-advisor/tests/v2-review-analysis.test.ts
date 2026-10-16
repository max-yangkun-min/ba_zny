import test from 'node:test';import assert from 'node:assert/strict';
import {reviewMetrics,checkReviewAnalysis} from '../server/v2-review-analysis.js';
test('Review statistics exclude future prices and distinguish price observations from returns',()=>{
 const bars=Array.from({length:25},(_,i)=>({date:`2026-09-${String(i+1).padStart(2,'0')}`,close:10+i,high:11+i,low:9+i,volume:100+i}));
 const result=reviewMetrics([...bars,{date:'2099-01-01',close:99999}], '2026-09-25');assert.equal(result.last_close,34);assert.equal(result.ma5,32);assert.equal(result.ma20,24.5);assert.equal(result.consecutive_up,24);assert.equal(result.high_20,35);assert.equal(result.low_20,14);assert.equal(result.change_5d_pct,(34/29-1)*100);assert.match(result.method,/未复权/);assert.throws(()=>reviewMetrics([],'2026-09-25'),/没有可用/);
});
test('Intelligent review requires complete original universe and real per-stock evidence; missing data stays uncertain',()=>{
 const packet={stocks:[{code:'600000.SH',metrics:{last_close:10}},{code:'300130.SZ',metrics:null}],evidence:[{id:'daily:600000.SH',code:'600000.SH'}],limitations:['source unavailable']};
 const row=(code:string)=>({code,verdict:'uncertain',thesis:'fixture',changes:[],risks:[],watch_plan:[{condition:'fixture condition',response:'fixture response'}],evidence_ids:code==='600000.SH'?['daily:600000.SH']:[]});const result={summary:'fixture',stocks:[row('600000.SH'),row('300130.SZ')],limitations:[]};
 assert.deepEqual(checkReviewAnalysis(result,packet).limitations,['source unavailable']);assert.throws(()=>checkReviewAnalysis({...result,stocks:[row('600000.SH')]},packet));assert.throws(()=>checkReviewAnalysis({...result,stocks:[row('600000.SH'),{...row('300130.SZ'),verdict:'valid'}]},packet),/缺少行情/);assert.throws(()=>checkReviewAnalysis({...result,stocks:[{...row('600000.SH'),evidence_ids:['invented']},row('300130.SZ')]},packet),/真实证据/);assert.throws(()=>checkReviewAnalysis({...result,stocks:[row('600000.SH'),row('600999.SH')]},packet),/原推荐/);
 const assess=(metrics:any)=>checkReviewAnalysis({...result,stocks:[{...row('600000.SH'),verdict:'valid'},row('300130.SZ')]},{...packet,as_of:'2026-10-14',stocks:[{code:'600000.SH',metrics},{code:'300130.SZ',metrics:null}]});
 assert.throws(()=>assess({bars:1,last_day:'2026-10-14'}),/20根/);assert.throws(()=>assess({bars:40,last_day:'2020-01-01'}),/7天/);assert.equal(assess({bars:40,last_day:'2026-10-14'}).stocks[0].verdict,'valid');
});
