import type {Research} from '../../shared/research';
export const isActive=(run:Research)=>['queued','running'].includes(run.status);
export function resultHeading(run:Research){
 if(run.delivery)return ({recommendations:'本次操作建议',no_recommendation:'本次没有符合条件的推荐',insufficient_data:'资料不足，未形成操作建议',analysis:'研究分析',discussion:'本次研究结论',strategy_updated:'策略更新结果'})[run.delivery.outcome];
 if(isActive(run))return '正在形成研究结论';
 return run.status==='canceled'?'本次研究已停止':'本次未生成正式结果';
}
export const canRepeat=(run:Research)=>!isActive(run)&&['research','trial'].includes(run.kind)&&!!run.strategyVersionId;
export const canDiscuss=(run:Research)=>!isActive(run)&&run.kind!=='creation'&&!!run.strategyVersionId;
