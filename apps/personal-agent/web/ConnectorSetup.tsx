import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { Modal } from './Modal';
import { FormSelect } from './FormSelect';
const FEISHU='connector.builtin.feishu';
type Answers=Parameters<typeof api.saveConnectorQuestionnaire.mutate>[0]['answers'];
export function ConnectorSetup({onClose,onSaved}: {onClose:()=>void;onSaved:(notice:string)=>void}) {
 const cache=useQueryClient();
 const view=useQuery({queryKey:['connectorQuestionnaire',FEISHU],queryFn:()=>api.connectorQuestionnaire.query({name:FEISHU}),staleTime:0});
 const [answers,setAnswers]=useState<Answers | null>(null);
 const [dirty,setDirty]=useState(false);
 useEffect(()=>{if(view.data && !dirty) setAnswers(view.data.answers);},[view.data,dirty]);
 const save=useMutation({mutationFn:()=>api.saveConnectorQuestionnaire.mutate({name:FEISHU,answers:answers!}),onSuccess:async(result)=>{
  await Promise.all([cache.invalidateQueries({queryKey:['feishuForwarding']}),cache.invalidateQueries({queryKey:['rules']}),cache.invalidateQueries({queryKey:['pushTokens']}),cache.invalidateQueries({queryKey:['connectorQuestionnaire',FEISHU]})]);
  if(!result.failures.length) {
   onSaved(result.removedRules.length ? `已保存。已删除旧规则：${result.removedRules.map(rule=>rule.text).join('；')}` : '已保存');
   onClose();
  }
 }});
 return <Modal title="飞书连接设置" onClose={onClose} dismissible={!save.isPending}>
  {view.isPending ? <output>正在读取当前设置…</output> : view.error ? <div role="alert"><p>{view.error.message}</p><button type="button" className="secondary-button" onClick={()=>void view.refetch()}>重试</button></div> : answers && <form className="connector-setup-form" onSubmit={event=>{event.preventDefault();setDirty(true);save.mutate();}}>
   <p className="settings-hint">关闭后保留当前设置；标注“默认”的偏好会在未设置时生效。</p>
   {view.data!.definition.questions.map(q=>{
    const answer=answers[q.id];const current=view.data!.rules.find(r=>r.source===FEISHU && r.text.startsWith(`${q.topic}：`));
    const options=q.options.map(o=>({value:o.value,label:`${o.label}${o.value===q.default ? '（默认）' : ''}`}));
    if(view.data!.answers[q.id]?.value==='current') options.unshift({value:'current',label:`保留当前：${current?.text ?? ''}`});
    return <div key={q.id} className="space-y-2"><label htmlFor={`setup-${q.id}`}>{q.title}</label><FormSelect id={`setup-${q.id}`} label={q.title} value={answer?.value ?? q.default} options={options} disabled={save.isPending} onValueChange={value=>{setDirty(true);setAnswers({...answers,[q.id]:{value}});}} />
     {q.options.find(o=>o.value===answer?.value)?.text && <input aria-label="人或群的名称" placeholder="填写具体人或群" maxLength={300} required disabled={save.isPending} value={answer.text ?? ''} onChange={e=>{setDirty(true);setAnswers({...answers,[q.id]:{...answer,text:e.target.value}});}} />}
    </div>;
   })}
   {view.data!.obsoleteRules.length > 0 && <section className="settings-hint"><p>保存后将删除以下旧偏好，改用本次选择：</p><ul>{view.data!.obsoleteRules.map(rule=><li key={rule.id}>{rule.text}</li>)}</ul></section>}
   {save.data?.removedRules.length ? <output>已删除旧规则：{save.data.removedRules.map(rule=>rule.text).join('；')}</output> : null}
   {view.data!.reactionError && <output>{view.data!.reactionError}</output>}
   {save.error && <p role="alert">{save.error.message}</p>}
   {save.data?.failures.length ? <div role="alert"><p>其他项目已保存，以下项目未完成，可重新提交：</p>{save.data.failures.map(f=><p key={f.id}>{f.title}：{f.message}</p>)}</div> : null}
   <button type="submit" className="settings-primary" disabled={save.isPending}>{save.isPending ? '正在保存…' : '保存设置'}</button>
  </form>}
 </Modal>;
}
export function ConnectorSetupAction() {
 const [open,setOpen]=useState(false);
 const [notice,setNotice]=useState('');
 // Start reading on mount so the ordinary reopen path is already prefetched.
 const cache=useQueryClient();
 useEffect(()=>{void cache.prefetchQuery({queryKey:['connectorQuestionnaire',FEISHU],queryFn:()=>api.connectorQuestionnaire.query({name:FEISHU})});},[cache]);
 return <><button className="settings-link" type="button" onClick={()=>{setNotice('');setOpen(true);}}>重新设置</button>{notice && <output>{notice}</output>}{open && <ConnectorSetup onClose={()=>setOpen(false)} onSaved={setNotice} />}</>;
}
