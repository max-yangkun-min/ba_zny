import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

const stamp = (value: string | null, timezone: string) => value ? new Intl.DateTimeFormat('zh-CN',{timeZone:timezone,dateStyle:'short',timeStyle:'short'}).format(new Date(value)) : '—';
const statusNames: Record<string,string> = { shared:'此前合并处理',checking:'正在检查',quiet:'无需处理',dispatched:'已交给助手',queued:'等待处理',running:'正在处理',succeeded:'已完成',failed:'处理失败',completed:'已完成',interrupted:'未完成',waiting_for_input:'等待信息',waiting:'等待信息',stopping:'正在停止',stopped:'已停止' };

export function Schedules({ onArrange }: {onArrange:(text:string)=>void}) {
  const cache=useQueryClient(); const [selected,setSelected]=useState<string|null>(null);
  const [confirmDelete,setConfirmDelete]=useState<string|null>(null);
  const list=useQuery({queryKey:['schedules'],queryFn:()=>api.schedules.list.query(),refetchInterval:10000});
  const action=useMutation({mutationFn:(input:{id:string;action:"stop"|"start"|"renew"|"delete"})=>api.schedules.update.mutate(input),onSuccess:()=>{setConfirmDelete(null);void cache.invalidateQueries({queryKey:['schedules']});}});
  return <div className="schedule-list"><p>周期最密10 分钟一次，七天后自动停止。发现情况时，助手会处理并把结果发到聊天。</p>
    <button className="secondary-button" onClick={()=>onArrange('我想新建或修改一个定时任务：')}>新建或修改定时任务</button>
    {list.isPending && <p>加载安排中…</p>}{list.error && <p role="alert">{list.error.message}</p>}{action.error && <p role="alert">{action.error.message}</p>}
    {!list.isPending && !list.data?.length && <p>还没有定时安排，直接告诉助手想做什么。</p>}
    {list.data?.map(item=>{
      const expired=item.expires_at<=new Date().toISOString(); const editable=!item.deleted&&!expired;
      return <article className="schedule-card" key={item.id}><button className="schedule-title" aria-expanded={selected===item.id} onClick={()=>setSelected(selected===item.id?null:item.id)}><strong>{item.title}</strong><span>{item.deleted?'已删除，历史保留':expired?'已到期':item.enabled?'已安排':'已停止'} · {item.timezone}</span><small>下次：{expired||!item.enabled? '—':stamp(item.next_at,item.timezone)}{item.adjusted_at?'（助手调整）':''} · 到期：{stamp(item.expires_at,item.timezone)}</small></button>
      <p className="schedule-progress">上次进展：{item.progress?.conclusion || '暂无'}</p><div className="schedule-actions">{editable && <><button disabled={action.isPending} onClick={()=>action.mutate({id:item.id,action:item.enabled?'stop':'start'})}>{item.enabled?'停止触发':'恢复'}</button></>}{!item.deleted&&expired&&<button disabled={action.isPending} onClick={()=>action.mutate({id:item.id,action:'renew'})}>续开七天</button>}{!item.deleted&&<button disabled={action.isPending} onClick={()=>setConfirmDelete(item.id)}>删除</button>}</div>
      {confirmDelete===item.id && <div><p>删除后不再触发，当前工作继续，历史保留。</p><button disabled={action.isPending} onClick={()=>action.mutate({id:item.id,action:'delete'})}>确认删除</button><button onClick={()=>setConfirmDelete(null)}>取消</button></div>}
      {selected===item.id && <ScheduleDetails id={item.id} timezone={item.timezone} />}</article>;
    })}
  </div>;
}
function ScheduleDetails({id,timezone}:{id:string;timezone:string}) {
  const [offset,setOffset]=useState(0);const [selected,setSelected]=useState<string|null>(null);
  const details=useQuery({queryKey:['schedules',id],queryFn:()=>api.schedules.get.query({id})});
  const runs=useQuery({queryKey:['schedules',id,'runs',offset],queryFn:()=>api.schedules.runs.query({id,offset}),refetchInterval:10000});
  const run=useQuery({queryKey:['schedules','run',selected],queryFn:()=>api.schedules.run.query({id:selected!}),enabled:!!selected,refetchInterval:query=>['checking','dispatched','queued','running','waiting','stopping'].includes(query.state.data?.status??'')?10000:false});
  return <div className="schedule-details">{details.error&&<p>{details.error.message}</p>}{details.data&&<><p>{details.data.description}</p><p>{details.data.instruction}</p><details><summary>查看脚本</summary><pre>{details.data.script}</pre><small>工作目录：{details.data.workdir} · 时间规则：{details.data.dueAt ? stamp(details.data.dueAt, timezone) : details.data.cron}</small></details></>}
  <h3>执行记录</h3>{runs.isPending&&<p>加载记录中…</p>}{runs.error&&<p>{runs.error.message}</p>}{runs.data?.map(item=><div key={item.id}><button onClick={()=>setSelected(selected===item.id?null:item.id)} aria-expanded={selected===item.id}>{stamp(item.scheduled_at,timezone)} · {statusNames[item.status]??item.status}</button>{selected===item.id&&<div>{run.isPending&&<p>加载结果中…</p>}{run.error&&<p>{run.error.message}</p>}{run.data&&<><p>{run.data.timed_out?'检查超时':run.data.status==='quiet'?'检查完成，无需处理':statusNames[run.data.status]??run.data.status}</p>{run.data.error&&<p>{run.data.error}</p>}<details><summary>查看原始输出</summary><pre>{run.data.output||'没有输出'}</pre></details></>}</div>}</div>)}
  <div className="schedule-actions"><button disabled={!offset||runs.isFetching} onClick={()=>setOffset(offset-10)}>较新记录</button><button disabled={(runs.data?.length??0)<10||runs.isFetching} onClick={()=>setOffset(offset+10)}>更早记录</button></div></div>;
}
