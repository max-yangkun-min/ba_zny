import test from 'node:test';
import assert from 'node:assert/strict';
import {belongsTo,displayDecision,groupStrategies,type Strategy} from '../src/workspace/model';
import type {Research} from '../shared/research';

test('workbench groups versions by strategy identity and keeps same-name private copies separate',()=>{
  const version=(id:string,strategyId:string,n:number|null)=>({id,strategyId,version:n,manifest:{name:'同名策略'}} as Strategy);
  const rows=[version('v1','builtin',1),version('private-draft','private',null),version('v2','builtin',2),version('draft','builtin',null)];
  const groups=groupStrategies(rows),builtin=groups.find(g=>g.id==='builtin')!;
  assert.equal(groups.length,2);assert.equal(builtin.strategy.id,'draft');assert.equal(builtin.versions.find(s=>s.version!==null)?.id,'v2');
  assert.equal(belongsTo({strategyVersionId:'v1'} as Research,builtin.versions),true);
  assert.equal(belongsTo({strategyVersionId:'private-draft'} as Research,builtin.versions),false);
});
test('decision labels preserve unknown actions and never turn missing values into buy instructions',()=>{
  assert.equal(displayDecision('buy'),'买入');assert.equal(displayDecision('observe'),'等待条件满足');
  assert.equal(displayDecision('avoid'),'暂不买入');assert.equal(displayDecision('sell'),'卖出');
  assert.equal(displayDecision('custom-condition'),'custom-condition');assert.equal(displayDecision(null),'—');
});


test('parameter defaults change only declared values and preserve strategy methods and constraints',async()=>{
 const {withParameterDefaults}=await import('../src/strategies/parameter-defaults');
 const manifest={name:'测试策略',conditions:['收盘确认'],inputSchema:{type:'object',properties:{period:{type:'integer',minimum:2,default:60},enabled:{type:'boolean',default:true},scope:{type:'object',properties:{codes:{type:'array',items:{type:'string'}}}},optional:{type:'string',default:'old'}},additionalProperties:false}};
 const files=[{path:'SKILL.md',content:'原始方法'},{path:'strategy.json',content:JSON.stringify(manifest)}];
 const next=withParameterDefaults(files,{period:20,enabled:false,scope:{codes:['600000']},undeclared:'ignored'}),saved=JSON.parse(next[1].content);
 assert.equal(next[0].content,'原始方法');assert.deepEqual(saved.conditions,manifest.conditions);assert.equal(saved.inputSchema.properties.period.minimum,2);assert.equal(saved.inputSchema.properties.period.default,20);assert.equal(saved.inputSchema.properties.enabled.default,false);assert.deepEqual(saved.inputSchema.properties.scope.default,{codes:['600000']});assert.equal('default' in saved.inputSchema.properties.optional,false);assert.equal('undeclared' in saved.inputSchema.properties,false);assert.equal(JSON.parse(files[1].content).inputSchema.properties.period.default,60);
});
