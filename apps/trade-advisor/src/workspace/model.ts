import type {Research,StrategySnapshot} from '../../shared/research';
export type Strategy=Omit<StrategySnapshot,'files'>;
export function groupStrategies(items:Strategy[]){
  const groups=new Map<string,Strategy[]>();
  for(const item of items){const versions=groups.get(item.strategyId)||[];versions.push(item);groups.set(item.strategyId,versions);}
  return [...groups].map(([id,versions])=>({id,versions:versions.sort((a,b)=>(b.version??Infinity)-(a.version??Infinity)),strategy:versions.find(s=>s.version===null)||versions[0]}));
}
export function belongsTo(run:Research,versions:Strategy[]){return versions.some(s=>s.id===run.strategyVersionId);}
const actions:Record<string,string>={buy:'买入',observe:'等待条件满足',avoid:'暂不买入',sell:'卖出',hold:'持有'};
export function displayDecision(value:unknown){return typeof value==='string'?actions[value]||value:displayValue(value);}
export function displayValue(value:unknown):string{return value===null||value===undefined?'—':typeof value==='object'?JSON.stringify(value):String(value);}
