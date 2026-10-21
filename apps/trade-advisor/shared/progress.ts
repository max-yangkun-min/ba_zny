import type {Research} from './research';
import type {BacktestJob} from './evaluation';

export type ResearchActivity={run:Pick<Research,'id'|'status'|'started'|'created'|'updated'|'error'>&{hasDelivery:boolean;timeoutSeconds?:number|null};events:{sequence:number;kind:string;text:string;created:string;data?:Record<string,unknown>}[];messages:{sequence:number;text:string;created:string;kind:string}[]};
export function researchBudget(run:ResearchActivity['run'],now=Date.now()){
 const limit=run.timeoutSeconds;
 if(typeof limit!=='number'||!Number.isFinite(limit)||limit<=0)return null;
 if(!run.started||run.status==='queued')return {limit,elapsed:0,remaining:limit,waiting:true};
 const end=['running'].includes(run.status)?now:Date.parse(run.updated),start=Date.parse(run.started);
 if(!Number.isFinite(start)||!Number.isFinite(end))return null;
 const elapsed=Math.max(0,Math.floor((end-start)/1000));return {limit,elapsed,remaining:Math.max(0,limit-elapsed),waiting:false};
}
export function backtestProgress(job:BacktestJob){
  const total=job.days.length,completed=Math.max(0,Math.min(total,job.completedDays));
  const active=['queued','running'].includes(job.status),accounting=job.status==='running'&&total>0&&completed===total;
  const date=job.days[completed],researchId=date?job.researchIds[date]:undefined;
  return {total,completed,percent:total?Math.floor(completed/total*100):0,active,accounting,date,researchId,
    stage:job.status==='queued'?'等待执行':job.status==='completed'?'结果已保存':job.status==='failed'?'回测未完成':job.status==='canceled'?'回测已取消':accounting?'核算成交与组合收益':researchId?'分析历史截点':'准备历史研究',
    step:job.status==='completed'?3:accounting?2:job.status==='queued'?0:1};
}
export function researchStage(activity:ResearchActivity){
  const {run,events}=activity;
  if(run.status==='failed')return '分析未完成';
  if(run.status==='canceled')return '分析已取消';
  if(run.status==='completed')return '结果已保存';
  if(run.hasDelivery)return '结果已提交，等待执行结束';
  if(run.status==='queued')return '等待后台执行';
  const event=events.at(-1);
  if(event?.data?.name==='AskUserQuestion')return '等待补充确认';
  if(event?.kind==='tool')return /code_mode|Bash/.test(String(event.data?.name))?'分析与计算':'读取资料与执行工具';
  if(event?.kind==='dispatch')return '模型正在分析';
  if(event?.kind==='connected')return '研究连接已就绪';
  return '正在准备与分析';
}
