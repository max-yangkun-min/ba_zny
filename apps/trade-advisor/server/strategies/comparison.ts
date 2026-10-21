import type {Store} from '../store.js';
import type {Research,StrategySnapshot} from '../../shared/research.js';
import type {BacktestJob} from '../../shared/evaluation.js';
import {stable} from '../market/contracts.js';

/** Compare recorded evidence, never infer performance from prose or generated samples. */
export function compareEvidence(store:Store,owner:string,left:StrategySnapshot,right:StrategySnapshot){
  const exists=(table:string)=>!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const runs:Research[]=exists('research_runs')?store.db.prepare('SELECT body FROM research_runs WHERE owner=?').all(owner).map((r:any)=>JSON.parse(r.body)):[];
  const jobs:BacktestJob[]=exists('research_backtests')?store.db.prepare('SELECT body FROM research_backtests WHERE owner=?').all(owner).map((r:any)=>JSON.parse(r.body)):[];
  const summaries=(snapshot:StrategySnapshot)=>{
    // A mutable draft ID alone does not identify the method that was tested.
    const selected=runs.filter(r=>r.strategyVersionId===snapshot.id&&r.strategyHash===snapshot.hash),datasets=new Set(selected.flatMap(r=>r.delivery?.datasetIds||[]));
    const coverage=[...datasets].flatMap(id=>{if(!exists('research_datasets'))return [];const row=store.db.prepare('SELECT body FROM research_datasets WHERE owner=? AND id=?').get(owner,id) as any;if(!row)return [];const d=JSON.parse(row.body);return [{id,capability:d.capability,source:d.source,status:d.status,marketTime:d.provenance.marketTime,classification:d.provenance.classification,classificationVersion:d.provenance.classificationVersion,adjustment:d.provenance.adjustment,rows:d.coverage.returned,pointInTime:d.coverage.historicalPointInTimeVerified,missing:d.missing}];});
    return {id:snapshot.id,hash:snapshot.hash,runCount:selected.length,completed:selected.filter(r=>r.status==='completed').length,coverage,runs:selected.map(r=>({id:r.id,kind:r.kind,status:r.status,cutoff:r.cutoff||null,input:r.input,outcome:r.delivery?.outcome||null,summary:r.delivery?.summary||null})),evaluations:jobs.filter(j=>j.request.versionId===snapshot.id&&j.strategyHash===snapshot.hash).map(j=>({id:j.id,status:j.status,start:j.request.start,end:j.request.end,scope:j.request.scope,assumptions:j.request.assumptions,mode:j.request.mode,returnPct:j.result?.return_pct??null,drawdownPct:j.result?.max_drawdown_pct??null,benchmarkPct:j.result?.benchmark_return_pct??null}))};
  };
  const l=runs.filter(r=>r.strategyVersionId===left.id&&r.strategyHash===left.hash&&r.delivery&&r.status==='completed'),r=runs.filter(r=>r.strategyVersionId===right.id&&r.strategyHash===right.hash&&r.delivery&&r.status==='completed');
  const decisions=l.flatMap(a=>r.filter(b=>a.kind===b.kind&&stable(a.input)===stable(b.input)&&(a.cutoff||null)===(b.cutoff||null)).map(b=>{
    const sameEvidence=!!a.delivery!.datasetIds.length&&stable([...a.delivery!.datasetIds].sort())===stable([...b.delivery!.datasetIds].sort());
    const artifacts=(run:Research)=>run.delivery!.artifacts.map(ref=>{const row=store.db.prepare('SELECT v.body FROM research_artifact_revisions v JOIN research_artifacts a ON a.id=v.artifact_id WHERE a.research_id=? AND a.id=? AND v.revision=?').get(run.id,ref.id,ref.revision) as any;return row?JSON.parse(row.body):null;}).filter(Boolean);
    const ac=artifacts(a),bc=artifacts(b);
    return {leftResearchId:a.id,rightResearchId:b.id,comparable:sameEvidence,reason:sameEvidence?'输入、截点与冻结证据相同':'缺少共同的冻结证据；仅并排阅读，不归因于方法优劣',leftSummary:a.delivery!.summary,rightSummary:b.delivery!.summary,outcomeChanged:a.delivery!.outcome!==b.delivery!.outcome,artifactsChanged:stable(ac.map(v=>({title:v.title,content:v.content})))!==stable(bc.map(v=>({title:v.title,content:v.content}))),leftArtifacts:a.delivery!.artifacts,rightArtifacts:b.delivery!.artifacts};
  }));
  const performance=jobs.filter(a=>a.request.versionId===left.id&&a.strategyHash===left.hash&&a.status==='completed'&&a.result).flatMap(a=>jobs.filter(b=>b.request.versionId===right.id&&b.strategyHash===right.hash&&b.status==='completed'&&b.result).map(b=>{
    const settings=(j:BacktestJob)=>{const {versionId,model,...rest}=j.request;return rest;};
    const comparable=stable(settings(a))===stable(settings(b))&&stable([...a.datasetIds].sort())===stable([...b.datasetIds].sort())&&!!a.datasetIds.length;
    return {leftId:a.id,rightId:b.id,comparable,reason:comparable?'范围、区间、频率、成交假设和冻结资料相同':'范围、区间、假设或资料不同，不能直接比较收益',returnDifference:comparable&&typeof a.result!.return_pct==='number'&&typeof b.result!.return_pct==='number'?b.result!.return_pct-a.result!.return_pct:null};
  }));
  return {left:summaries(left),right:summaries(right),decisions,performance};
}
