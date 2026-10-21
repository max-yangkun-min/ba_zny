import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {backtestProgress,researchStage,researchBudget,type ResearchActivity} from '../shared/progress';
import {BacktestProgress} from '../src/research/Progress';
import type {BacktestJob} from '../shared/evaluation';
const job={id:'test',status:'running',days:['2025-08-01','2025-08-04','2025-08-05'],completedDays:0,researchIds:{},created:'2025-08-01T00:00:00Z',updated:'2025-08-01T00:01:00Z'} as BacktestJob;
test('research time budget uses the frozen task limit and never counts queue time or keeps ticking after completion',()=>{
 const run:ResearchActivity['run']={id:'test',status:'running',hasDelivery:false,error:null,started:'2025-08-01T00:02:00Z',created:job.created,updated:'2025-08-01T00:03:00Z',timeoutSeconds:600};
 assert.equal(researchBudget(run,Date.parse('2025-08-01T00:04:00Z'))?.remaining,480);
 assert.equal(researchBudget({...run,status:'queued',started:null},Date.parse('2025-08-01T00:20:00Z'))?.remaining,600);
 assert.equal(researchBudget({...run,status:'completed'},Date.parse('2025-08-01T01:00:00Z'))?.elapsed,60);
 assert.equal(researchBudget(run,Date.parse('2025-08-01T01:00:00Z'))?.remaining,0);
 assert.equal(researchBudget({...run,timeoutSeconds:null}),null);
});
test('backtest progress uses completed decisions and keeps accounting distinct from overall completion',()=>{
  assert.equal(backtestProgress(job).percent,0);
  const p=backtestProgress({...job,completedDays:2,researchIds:{'2025-08-05':'actual-child'}});assert.equal(p.percent,66);assert.equal(p.researchId,'actual-child');assert.equal(p.date,'2025-08-05');
  const accounting=backtestProgress({...job,completedDays:3});assert.equal(accounting.percent,100);assert.equal(accounting.accounting,true);assert.equal(accounting.stage,'核算成交与组合收益');assert.equal(accounting.step,2);
  assert.equal(backtestProgress({...job,status:'completed',completedDays:3}).step,3);
  assert.equal(backtestProgress({...job,status:'canceled',completedDays:1}).percent,33);
});
test('analysis reflects real lifecycle and tool events without inventing a percentage',()=>{
  const activity:ResearchActivity={run:{id:'test',status:'running',hasDelivery:false,error:null,started:job.created,created:job.created,updated:job.updated},events:[{sequence:1,kind:'tool',text:'执行程序',created:job.created,data:{name:'code_mode_run'}}],messages:[]};
  assert.equal(researchStage(activity),'分析与计算');
  assert.equal(researchStage({...activity,run:{...activity.run,hasDelivery:true}}),'结果已提交，等待执行结束');
  assert.equal(researchStage({...activity,run:{...activity.run,status:'failed'}}),'分析未完成');
});
test('progress renders accessible measured bar, accounting activity and saved partial progress',()=>{
  const html=renderToStaticMarkup(createElement(BacktestProgress,{job:{...job,completedDays:2}}));assert.match(html,/value="2"/);assert.match(html,/max="3"/);assert.match(html,/66%/);
  const accounting=renderToStaticMarkup(createElement(BacktestProgress,{job:{...job,completedDays:3}}));assert.match(accounting,/收益核算进行中/);assert.match(accounting,/核算成交与组合收益/);
  const canceled=renderToStaticMarkup(createElement(BacktestProgress,{job:{...job,status:'canceled',completedDays:1}}));assert.match(canceled,/33%/);assert.match(canceled,/本次任务已停止/);
});

// Actual BA calls carry JSON arguments; display the intent rather than generic tool labels.
test('tool activity prefers call description and preserves completion or error state',async()=>{
 const {toolActivityText,toolIntent}=await import('../server/ba/tool-activity');
 assert.equal(toolActivityText({name:'Bash',display_name:'执行命令',arguments:JSON.stringify({description:'检查均线策略需要的数据',command:'private command'})},'start'),'检查均线策略需要的数据 · 执行中');
 assert.equal(toolActivityText({name:'Bash',arguments:{description:'验证策略文件'},status:'done'},'result'),'验证策略文件 · 已完成');
 assert.equal(toolIntent({name:'lazy_tool_run',arguments:{tool:'save_strategy',arguments:{description:'保存双均线策略草稿'}}}),'保存双均线策略草稿');
 assert.equal(toolIntent({name:'lazy_tool_run',arguments:{tool:'save_strategy',arguments:{}}}),null);
 assert.equal(toolActivityText({name:'Bash',arguments:'{"description":',status:'error'},'result'),'Bash · 执行失败');
 assert.equal(toolActivityText({name:'Bash',arguments:{description:42},status:'cancelled'},'result'),'Bash · 已取消');
});
