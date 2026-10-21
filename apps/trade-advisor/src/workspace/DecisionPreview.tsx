import {lazy,Suspense,useState} from 'react';
import type {ArtifactRevision,Research} from '../../shared/research';
import {useResource} from '../v2/api';
import {Table,TableHeader,TableBody,TableRow,TableHead,TableCell,TableCaption} from '../components/ui/table';
import {displayDecision,displayValue} from './model';

const DatasetEvidence=lazy(()=>import('../artifacts/Renderer').then(m=>({default:m.DatasetEvidence})));

export function DecisionTable({artifact,run,preview=false}:{artifact:ArtifactRevision;run:Research;preview?:boolean}){
  if(artifact.content.type!=='table')return null;
  const {columns,rows}=artifact.content,actionKey=run.decisionTable?.actionField||'action';
  return <div className="table-scroll"><Table><TableCaption className="caption-top pb-3 text-left">{artifact.title}{preview&&rows.length>3?` · 展示前 3 / ${rows.length} 只`:''}</TableCaption><TableHeader><TableRow>{columns.map(c=><TableHead key={c.key}>{c.key===actionKey?'操作建议':c.label}</TableHead>)}</TableRow></TableHeader><TableBody>{(preview?rows.slice(0,3):rows).map((row,i)=><TableRow key={i}>{columns.map(c=><TableCell key={c.key} className={c.key===actionKey?'font-medium':''}>{c.key===actionKey?displayDecision(row[c.key]):displayValue(row[c.key])}</TableCell>)}</TableRow>)}</TableBody></Table>{!rows.length&&<p className="form-help">本次没有符合条件的证券。</p>}</div>;
}
export function DecisionPreview({run}:{run:Research}){
  const ref=run.delivery?.decisionArtifact;
  return ref?<LoadedDecision key={`${run.id}:${ref.id}:${ref.revision}`} run={run} id={ref.id} revision={ref.revision} preview/>:null;
}
export function LoadedDecision({run,id,revision,preview=false}:{run:Research;id:string;revision:number;preview?:boolean}){
  const [evidenceOpen,setEvidenceOpen]=useState(false);
  const artifact=useResource<ArtifactRevision>(`/api/workspace/research/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(id)}/${revision}`);
  return artifact.error?<p role="alert" className="notice">{artifact.error}</p>:artifact.data?<><DecisionTable artifact={artifact.data} run={run} preview={preview}/>{!preview&&artifact.data.datasetIds.length>0&&<details onToggle={e=>setEvidenceOpen(e.currentTarget.open)}><summary>查看数据来源与时点</summary>{evidenceOpen&&<Suspense fallback={<p>正在读取来源…</p>}>{artifact.data.datasetIds.map(id=><DatasetEvidence key={id} id={id}/>)}</Suspense>}</details>}</>:<p role="status" className="form-help">正在读取操作建议…</p>;
}
