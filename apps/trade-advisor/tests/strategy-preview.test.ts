import test from 'node:test';
import assert from 'node:assert/strict';
import {previewExample,previewManifest} from '../src/strategies/preview.js';
test('creator previews the edited package rather than stale saved metadata and tolerates incomplete editing',()=>{
  const source={format:1,name:'我的方法',description:'方法来自同一文件包',conditions:['新增量能条件'],dataRequirements:['日K'],flow:['读取日K','计算量比'],inputSchema:{type:'object',properties:{window:{type:'integer',default:20}}},deliveries:['table']};
  const preview=previewManifest([{path:'strategy.json',content:JSON.stringify(source)}]);assert.equal(preview.error,null);assert.deepEqual(preview.manifest?.conditions,['新增量能条件']);
  assert.equal(previewManifest([{path:'strategy.json',content:'{"format":'}]).manifest,null);assert.equal(previewManifest([{path:'strategy.json',content:JSON.stringify({...source,conditions:null})}]).manifest,null);
});
test('sample previews only render self-contained valid blocks; malformed data and foreign artifact links remain editable',()=>{
  const chart={type:'chart',chart:'line',x:'date',series:[{key:'value',label:'结构样例'}],rows:[{date:'样例1',value:1},{date:'样例2',value:2}]};assert.deepEqual(previewExample(JSON.stringify(chart)),[chart]);
  for(const value of [{...chart,rows:[null]},{...chart,series:[null]},{type:'artifact',artifactId:'foreign',revision:1},{type:'file',fileId:'foreign'},{type:'table',rows:[],columns:null}])assert.equal(previewExample(JSON.stringify(value)),null);
});
