import { contract } from './contract.mjs';
import { delivery } from './delivery.mjs';
import { budget } from './budget.mjs';
export const showcases = [contract, delivery, budget];
export function definition(sample) {
  return {name:sample.name,view:sample.view.toString(),stateFormat:'1',dataFormat:'1',actions:Object.fromEntries(Object.entries(sample.actions).map(([key,action])=>[key,{...action,code:action.code.toString()}]))};
}
export function layout(sample, instanceId) {
  return {id:'workspace',type:'row',chrome:false,gap:0,padding:0,look:{background:'#ffffff',color:'#28364b',font:'-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',fontSize:14,accent:sample.accent,borderWidth:0,radius:0,colors:{canvas:'#ffffff',panel:'#ffffff',foreground:'#28364b',muted:'#768395',header:'#ffffff',input:'#ffffff',user:'#edf3fa',assistant:'#f6f8fb',border:'#e8ecf2',accent:sample.accent}},children:[{id:'assistant',type:'block',title:sample.key==='contract'?'条款助手':sample.key==='delivery'?'交付助手':'预算助手',content:{host:'chat'},size:{px:340},min:280,max:440,header:{height:88},look:{background:'#fafbfd',border:'#e8ecf2',borderWidth:1,radius:0}},{id:'business',type:'block',content:{instance:instanceId},header:{visible:false},size:{weight:1},min:480}]};
}
