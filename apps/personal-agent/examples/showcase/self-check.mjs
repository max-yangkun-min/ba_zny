import assert from 'node:assert/strict';
import { showcases, definition, layout } from './index.mjs';
for(const sample of showcases){
  const data={id:'sample-data',revision:0,records:{items:structuredClone(sample.records)}};
  const component=definition(sample);
  const render=(0,eval)(`(${component.view})`);
  let result=render({state:{},data,event:{type:'mount'}});
  assert.ok(result.html.includes(sample.name));
  assert.ok(result.html.length<64000);
  assert.equal(result.action,undefined);
  const id=Object.keys(sample.records).at(-1);
  result=render({state:result.state,data,event:{type:'click',action:'select',value:id}});
  assert.equal(result.state.selected,id);
  assert.equal(result.state.selectedTitle,sample.records[id].title);
  for(const [name,spec] of Object.entries(component.actions)){
    const action=(0,eval)(`(${spec.code})`);
    assert.throws(()=>action({args:{id:'missing',amount:100},data}));
    const output=action({args:{id,amount:5500},data});
    assert.equal(output.changes.length,1);
    assert.equal(output.changes[0].key,id);
    if(name==='amount')for(const amount of [-1,Infinity,NaN,1000001])assert.throws(()=>action({args:{id,amount},data}));
  }
  assert.equal(layout(sample,'sample-instance').children[0].content.host,'chat');
}
console.log('Three showcase views and business action boundaries passed');
