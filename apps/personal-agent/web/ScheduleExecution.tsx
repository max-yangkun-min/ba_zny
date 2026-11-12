import { useState, lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { Markdown } from './Markdown';
import type { Attachment } from '../shared/types';
const BuiltinToolDetails = lazy(() => import('./BuiltinToolDetails'));

export default function ScheduleExecution({runId,onPreview}:{runId:string;onPreview:(file:Attachment)=>void}) {
  const detail = useQuery({queryKey:['scheduleExecution',runId],queryFn:()=>api.schedules.execution.query({id:runId})});
  const [selected,setSelected] = useState<number | null>(null);
  if(detail.isPending)return <p role="status">正在加载执行详情…</p>;
  if(detail.error)return <p role="alert">{detail.error.message}</p>;
  const data=detail.data!;
  return <div className="work-progress-grid"><section className="work-steps" aria-label="工作步骤"><h3>执行步骤</h3><ol className="task-progress-list">{data.steps.map(step=><li key={step.id}><button className="work-step-button" onClick={()=>setSelected(selected===step.id?null:step.id)}>{step.description}</button>{selected===step.id&&<Suspense fallback={<p>正在加载详情…</p>}><BuiltinToolDetails detail={JSON.parse(step.detail)} id={step.tool_id}/></Suspense>}</li>)}</ol></section><section className="work-result" aria-label="工作详情"><h3>成果与说明</h3>{data.files.map(file=><button key={file.id} onClick={()=>onPreview(file)}>{file.name}</button>)}<div className="markdown"><Markdown>{data.output||'结果会在本次执行结束后显示。'}</Markdown></div></section></div>;
}
