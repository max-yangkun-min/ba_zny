import test from 'node:test';
import assert from 'node:assert/strict';
import {assessDataset} from '../server/market/assessment.js';
import type {MarketDataset} from '../shared/market.js';
function data(rows:any[],capability:MarketDataset['capability']='daily',source:any='tencent'):MarketDataset{return {id:'test',capability,source,status:'available',rows,provenance:{provider:source,marketTime:null,fetchedAt:'2026-10-20T03:15:00Z',retrievedAt:'2026-10-20T03:15:01Z',availableAt:null,availableAtEvidence:null,classification:null,classificationVersion:null,adjustment:null,units:{},request:{capability,source,params:{}}},coverage:{returned:rows.length,historicalPointInTimeVerified:false},missing:[],access:{cache:'miss',providerRequests:1,sdkInvocations:0,elapsedMs:10}};}
const bar={code:'600000.SH',date:'2025-08-01',open:10,high:12,low:9,close:11,volume:1000,amount:11000};
test('field audit counts every row and null/invalid values, not only keys or first row',()=>{
 const r=assessDataset(data([bar,{...bar,volume:null,amount:NaN}]));assert.equal(r.fields.rate,87.5);assert.equal(r.fields.total,16);assert.deepEqual(r.fields.missing,[{field:'volume',count:1},{field:'amount',count:1}]);assert.equal(r.connection,'response');assert.equal(r.business,'limited');assert.equal(r.historical.status,'unverified');
 const missing=assessDataset(data([{...bar,volume:null,amount:null}]));assert.equal(missing.fields.rate,75);
});
test('empty response is connected but insufficient; cached response never asserts current network',()=>{
 const d=data([]);const r=assessDataset(d);assert.equal(r.connection,'response');assert.equal(r.fields.rate,null);assert.equal(r.business,'insufficient');d.access.cache='hit';assert.equal(assessDataset(d).connection,'cached_response');d.provenance.fetchedAt=null;assert.equal(assessDataset(d).connection,'unconfirmed');
});
test('complete current fields and provider PIT claim cannot independently prove history',()=>{
 const d=data([bar]);d.coverage.historicalPointInTimeVerified=true;const r=assessDataset(d);assert.equal(r.business,'available');assert.equal(r.fields.rate,100);assert.equal(r.historical.declaredVerified,true);assert.equal(r.historical.status,'unverified');
});
test('report index and raw corporate actions keep business limitations despite adapter success',()=>{
 const r=assessDataset(data([{code:'600000.SH',id:'report',title:'半年报',url:'https://example.org/report',publicationDate:'2025-08-22',reportPeriod:'2025-06-30'}],'financials','cninfo'));assert.equal(r.fields.rate,100);assert.equal(r.connection,'response');assert.equal(r.business,'limited');assert.match(r.reason,/报告索引/);
 const a=assessDataset(data([{code:'600000.SH',exDate:'2025-07-01',type:1,rawValues:[1,2,3,4]}],'corporate_actions','tdx'));assert.equal(a.connection,'response');assert.equal(a.business,'limited');assert.ok(a.fields.rate!<100);assert.match(a.reason,/数值含义/);
});
