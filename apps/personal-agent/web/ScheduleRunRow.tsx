import { useState, lazy, Suspense } from 'react';
import type { ScheduleRunCard, Attachment } from '../shared/types';
import { Modal } from './Modal';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from './api';
const ScheduleExecution = lazy(() => import('./ScheduleExecution'));

export default function ScheduleRunRow({ card, onArrange, onPreview }: { card: ScheduleRunCard; onArrange: (text: string) => void; onPreview: (file: Attachment) => void }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const stop = useMutation({ mutationFn: () => api.schedules.update.mutate({id:card.scheduleId,action:'stop'}) });
  const schedule = useQuery({queryKey:['schedules',card.scheduleId],queryFn:()=>api.schedules.get.query({id:card.scheduleId}),enabled:open});
  const incomplete = card.runs.some(run => run.status === 'incomplete');
  const running = card.runs.some(run => run.status === 'running');
  const latest = card.runs.at(-1)!;
  const time = (value: string) => new Date(value).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  const countLabel = card.runs.every(run=>new Date(run.scheduledAt).toDateString()===new Date().toDateString()) ? `今天 ${card.runs.length} 次` : `共 ${card.runs.length} 次`;
  const label = incomplete ? `${card.title} · 未完成，点击查看` : running ? `正在执行：${card.title}` : card.runs.length > 1 ? `已执行：${card.title} · ${countLabel} · 最近 ${time(latest.scheduledAt)}` : `已执行：${card.title} · ${time(latest.scheduledAt)}`;
  return <><button className="schedule-run-row" onClick={()=>setOpen(true)}>{label}</button>
    {open && <Modal title={card.title} onClose={()=>setOpen(false)} className="schedule-run-modal">
      <div className="schedule-run-entries">{card.runs.map(run => <section key={run.id}>
        <button className="schedule-title" aria-expanded={selected===run.id} onClick={()=>setSelected(selected===run.id?null:run.id)}>{new Date(run.scheduledAt).toLocaleString('zh-CN')} · {({running:'正在执行',completed:'已执行',incomplete:'未完成'})[run.status]}</button>
        {run.error && <p>{run.error}</p>}
        {selected===run.id && <Suspense fallback={<p role="status">正在加载执行详情…</p>}><ScheduleExecution runId={run.id} onPreview={file=>{setOpen(false);onPreview(file);}}/></Suspense>}
      </section>)}</div>
      {stop.error && <p role="alert">{stop.error.message}</p>}
      <footer className="schedule-actions"><button onClick={()=>{setOpen(false);onArrange(`我想修改定时任务「${card.title}」：`);}}>修改</button><button disabled={stop.isPending||stop.isSuccess||schedule.data?.enabled===0||!!schedule.data?.deleted} onClick={()=>stop.mutate()}>{stop.isPending?'正在停止…':stop.isSuccess||schedule.data?.enabled===0?'已停止':'停止这个定时任务'}</button></footer>
    </Modal>}
  </>;
}
