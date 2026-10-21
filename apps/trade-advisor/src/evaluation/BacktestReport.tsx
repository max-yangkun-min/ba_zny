import {useState,type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {BacktestJob} from '../../shared/evaluation';
import type {Research,ResearchMessage,ArtifactBlock} from '../../shared/research';
import {backtestReport} from '../../shared/backtest-report';
import {ArtifactContent,ArtifactReference,DataChart,DataTable,DatasetEvidence} from '../artifacts/Renderer';
import {ExecutionEvents} from '../research/ExecutionEvents';
import {ResearchProgress} from '../research/Progress';
import {api,useResource} from '../v2/api';
import './backtest-report.css';

const numeric=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v);
const format=(v:unknown,digits=2)=>numeric(v)?v.toLocaleString('zh-CN',{maximumFractionDigits:digits,minimumFractionDigits:digits}):'—';
function Expandable({title,children}:{title:string;children:()=>ReactNode}){const [open,setOpen]=useState(false);return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>{title}</summary>{open&&children()}</details>;}
function Plot({title,description,rows,series}:{title:string;description:string;rows:Record<string,any>[];series:{key:string;label:string}[]}){
  return <section className="backtest-chart-panel"><header><h3>{title}</h3><p>{description}</p></header><DataChart content={{type:'chart',chart:'line',x:'date',series,rows}}/><Expandable title={'查看本图全部数值 · '+rows.length+' 行'}>{()=> <DataTable columns={[{key:'date',label:'交易日'},...series]} rows={rows}/>}</Expandable></section>;
}
export function BacktestReport({job}:{job:BacktestJob}){
  const result=job.result!,view=backtestReport(job);
  const metrics=[['组合净收益',numeric(result.return_pct)?format(result.return_pct)+'%':'—'],['基准收益',numeric(result.benchmark_return_pct)?format(result.benchmark_return_pct)+'%':'—'],['超额收益',numeric(result.excess_return_pct)?format(result.excess_return_pct)+'%':'—'],['最大回撤',numeric(result.max_drawdown_pct)?format(result.max_drawdown_pct)+'%':'—'],['期末现金（元）',format(result.cash)],['交易费用（元）',format(result.fees)],['已成交 / 未成交',view.filled.length+' / '+view.unfilled.length],['平仓胜率',result.closed_positions>0&&numeric(result.win_rate)?format(result.win_rate)+'%':'尚无平仓样本']];
  const exportResult=()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(job,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='backtest-'+job.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
  return <div className="backtest-report">
    <section className="backtest-summary"><header><div><span className="eyebrow">研究结论 · 来自本次保存的账本</span><h2>{view.allCash?'本区间保持现金，尚未验证交易收益':'区间表现与核算结论'}</h2></div><button className="button" onClick={exportResult}>导出本次原始结果</button></header><ul>{view.conclusions.map((text,i)=><li key={i}>{text}</li>)}</ul>{view.issues.map((text,i)=><p className="notice red" role="alert" key={i}>{text}</p>)}<p className="form-help">以上为确定性统计解释，不是新增模型观点。逐时点的模型分析、判断依据和固定产物见下方。</p></section>
    <div className="backtest-metrics">{metrics.map(([label,value])=><div key={label}><small>{label}</small><strong>{value}</strong></div>)}</div>
    <section className="backtest-assumptions"><h3>本次冻结的执行口径</h3><p>初始资金 {format(result.initial_capital??job.request.initialCapital)} 元 · {job.request.assumptions.entry==='open'?'次日开盘':'次日收盘'}参考成交 · 买入日计持有第1日 · 持有 {job.request.assumptions.holdDays} 个交易日 · 单标的 {job.request.assumptions.position}% · 往返成本 {job.request.assumptions.cost}% · 单边滑点 {job.request.slippageBps} 基点</p><p>{result.method||'未保存核算方法说明'}</p><p>基准 {job.request.assumptions.benchmark} · {job.request.mode==='snapshot-price'?'当前成分、未复权价格回看，不计公司行动，非严格PIT':'按本次历史资料准入范围'} · {view.curve.length} 个有记录交易日</p></section>
    <div className="backtest-chart-grid">
      <Plot title="累计收益与基准对比" description="以初始净值1为基点换算为百分比；红色为组合，绿色为基准。" rows={view.curve} series={[{key:'returnPct',label:'组合累计收益（%）'},{key:'benchmarkPct',label:'基准累计收益（%）'}]}/>
      <Plot title="超额收益变化" description="同日组合累计收益减基准累计收益，单位为百分点。" rows={view.curve} series={[{key:'excessPct',label:'累计超额（百分点）'}]}/>
      <Plot title="回撤过程对比" description="各自相对于初始净值及此前峰值计算；负值表示回撤。" rows={view.curve} series={[{key:'drawdown',label:'组合回撤（%）'},{key:'benchmarkDrawdown',label:'基准回撤（%）'}]}/>
      <Plot title="每日涨跌对比" description="相邻已保存交易日的净值变动；首日没有前日净值，保留空值。" rows={view.curve} series={[{key:'dailyPct',label:'组合当日变化（%）'},{key:'benchmarkDailyPct',label:'基准当日变化（%）'}]}/>
      <Plot title="资金与持仓金额" description="现金、持仓市值、应收款分别列示，均来自逐日账本，单位元。" rows={view.curve} series={[{key:'cash',label:'现金（元）'},{key:'holdingValue',label:'持仓市值（元）'},{key:'receivables',label:'应收款（元）'}]}/>
      <Plot title="持仓数量变化" description="每个交易日收盘账本中的持仓标的数，不是候选数。" rows={view.curve} series={[{key:'positionCount',label:'持仓标的数'}]}/>
    </div>
    <section className="backtest-data-panel"><h2>已平仓标的收益对比</h2><p className="form-help">使用每笔已成交卖出记录保存的净收益率；未平仓、未成交不记为零收益。相同证券的不同平仓记录分别保留。</p>{view.sells.length?<ArtifactContent researchId="" content={{type:'chart',chart:'bar',x:'trade',series:[{key:'returnPct',label:'已平仓净收益（%）'}],rows:view.sells.map((o:any)=>({trade:o.date+' '+o.code,returnPct:numeric(o.return_pct)?o.return_pct:null}))}}/>:<p className="notice">本区间尚无已平仓交易，不能计算平仓胜率或绘制实际交易收益柱状图。</p>}</section>
    <section className="backtest-data-panel"><h2>成交与未成交明细</h2>{!view.orders.length?<p className="notice">本次没有订单记录，不生成示例成交；请结合历史判断核对是否未产生信号、尚未到可成交日或资料不足。</p>:<ArtifactContent researchId="" content={{type:'table',columns:[{key:'date',label:'交易日'},{key:'code',label:'证券'},{key:'side',label:'方向'},{key:'status',label:'成交状态'},{key:'price',label:'参考价格（元）'},{key:'units',label:'模拟数量'},{key:'fee',label:'费用（元）'},{key:'amount',label:'资金金额（元）'},{key:'reason',label:'未成交原因'}],rows:view.orders}}/>}</section>
    <details className="backtest-data-panel"><summary>逐日组合、持仓与现金原始记录 · {view.curve.length} 日</summary><DataTable columns={[{key:'date',label:'交易日'},{key:'nav',label:'组合净值'},{key:'benchmark',label:'基准净值'},{key:'cash',label:'现金（元）'},{key:'holding_value',label:'持仓市值（元）'},{key:'receivables',label:'应收款（元）'},{key:'positions',label:'持仓原始记录'},{key:'events',label:'权益/账本事件'}]} rows={result.curve||[]}/></details>
    <details className="backtest-data-panel"><summary>风险指标与统计原值</summary><p className="form-help">短区间年化和夏普不具备长期表现解释力；原始记录缺失时显示空值。</p><DataTable columns={[{key:'name',label:'指标'},{key:'value',label:'保存的原值'}]} rows={[['年化收益（%）',result.annualized_return_pct],['年化波动（%）',result.annualized_volatility_pct],['夏普',result.sharpe],['夏普无风险利率',result.sharpe_risk_free_rate],['平仓次数',result.closed_positions],['换手率',result.turnover]].map(([name,value])=>({name,value:value??null}))}/></details>
    <section className="backtest-data-panel"><h2>数据范围与限制</h2>{(result.limitations||[]).map((text:string,i:number)=><p className="notice" key={i}>{text}</p>)}{!result.limitations?.length&&<p className="form-help">本次结果未保存额外限制说明，不等于历史资料已经完整核验。</p>}<Expandable title={'冻结资料来源与时点 · '+job.datasetIds.length+' 份'}>{()=> <EvidenceList ids={job.datasetIds}/>}</Expandable></section>
  </div>;
}
function EvidenceList({ids}:{ids:string[]}){return <>{ids.map(id=><div className="backtest-evidence-item" key={id}><code>{id}</code><DatasetEvidence id={id}/></div>)}</>;}

export function HistoricalAnalysis({job}:{job:BacktestJob}){
  const dates=Object.keys(job.researchIds).sort(),[chosen,setChosen]=useState(''),date=dates.includes(chosen)?chosen:dates[0],id=date?job.researchIds[date]:undefined;
  return <section className="backtest-data-panel"><header className="backtest-analysis-heading"><div><h2>逐时点分析、数据结果与结论</h2><p className="form-help">每次判断引用当时固定的策略、输入、资料和产物版本。</p></div><label className="field">查看历史判断日期<select value={date||''} onChange={e=>setChosen(e.target.value)}>{dates.map(d=><option key={d} value={d}>{d}</option>)}</select></label></header>{id?<DecisionAnalysis key={id} id={id} active={['queued','running'].includes(job.status)}/>:<p>尚未创建历史判断，开始执行后在这里展示真实记录。</p>}</section>;
}
function DecisionAnalysis({id,active}:{id:string;active:boolean}){
  const resource=useResource<Research>('/api/workspace/research/'+encodeURIComponent(id),active?2000:0),run=resource.data;
  return <>{resource.error&&<p className="notice red" role="alert">{resource.error}</p>}{run&&<><div className="backtest-analysis-meta"><span>{run.strategyName} · {run.strategyVersion===null?'草稿':'v'+run.strategyVersion}</span><span>模型 {run.model}</span><Link to={'/workspace/research/'+id}>打开完整研究 ↗</Link></div><ResearchProgress id={id}/>{run.delivery?<><h3>本时点正式结论</h3><ArtifactContent researchId={id} content={{type:'markdown',text:run.delivery.summary}}/><p className="form-help">结论类型：{({recommendations:'有研究信号',no_recommendation:'无符合条件的信号',insufficient_data:'资料不足',analysis:'分析报告',discussion:'讨论',strategy_updated:'策略已更新'})[run.delivery.outcome]}</p>{run.delivery.artifacts.map(a=><ArtifactReference key={a.id+':'+a.revision} researchId={id} id={a.id} revision={a.revision}/>)}</>:<p className="notice">本时点尚未保存正式结论，不以临时消息或执行完成替代。</p>}<div className="backtest-business-process"><Expandable title="业务过程、阶段发现与中间结果">{()=> <BusinessMessages id={id} active={active}/>}</Expandable></div><ExecutionEvents id={id} active={active}/></>}</>;
}
function BusinessMessages({id,active}:{id:string;active:boolean}){
  const [after,setAfter]=useState(0),messages=useResource<ResearchMessage[]>(`/api/workspace/research/${encodeURIComponent(id)}/messages?after=${after}`,active?3000:0);
  return <>{messages.error&&<p role="alert">{messages.error}</p>}{messages.loading&&<p>正在读取已保存过程…</p>}{messages.data?.map(m=><article className="backtest-business-message" key={m.id}><small>{new Date(m.created).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})} · {m.kind}</small><ArtifactContent researchId={id} content={{type:'markdown',text:m.text}}/>{m.blocks.map((block:ArtifactBlock,i:number)=><ArtifactContent key={i} researchId={id} content={block}/>)}</article>)}{messages.data?.length===0&&<p>本页没有业务消息。</p>}<div className="actions"><button className="button" disabled={!after} onClick={()=>setAfter(0)}>返回首批记录</button><button className="button" disabled={messages.data?.length!==200} onClick={()=>setAfter(messages.data!.at(-1)!.sequence)}>下一批记录</button></div></>;
}
