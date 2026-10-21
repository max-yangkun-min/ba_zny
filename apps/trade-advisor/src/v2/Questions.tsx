import {useState} from 'react';
import {api,rid,useResource} from './api';
import {Notice} from './components';
export default function Questions({jobId}:{jobId:string}){
  const resource=useResource<any[]>(`/api/runs/${jobId}/questions`,1500),[error,setError]=useState('');
  return <>{resource.data?.map(question=><Question key={question.id} question={question} onSubmit={async answer=>{setError('');try{await api(`/api/runs/${jobId}/answer`,'POST',{question_id:question.id,request_id:rid(),...answer});await resource.reload();}catch(e){setError((e as Error).message);}}}/>)}{(error||resource.error)&&<Notice error>{error||resource.error}</Notice>}</>;
}
function Question({question,onSubmit}:{question:any;onSubmit:(body:any)=>Promise<void>}){
  const [selections,setSelections]=useState<Record<number,number[]>>({}),[custom,setCustom]=useState<Record<number,string>>({}),[busy,setBusy]=useState(false);
  return <form className="panel" onSubmit={async e=>{e.preventDefault();setBusy(true);try{await onSubmit({selections,custom});}finally{setBusy(false);}}}><div className="panel-head"><h2>补充信息后继续</h2></div><div className="panel-body">{question.questions.map((q:any,i:number)=><fieldset key={i} style={{marginBottom:20}}><legend>{q.question}</legend>{q.options.map((option:any,index:number)=><label key={index} style={{display:'block',margin:'10px 0'}}><input type={q.multiSelect?'checkbox':'radio'} name={`question-${i}`} checked={(selections[i]||[]).includes(index)} onChange={()=>{const old=selections[i]||[];setSelections({...selections,[i]:q.multiSelect?(old.includes(index)?old.filter(n=>n!==index):[...old,index]):[index]});}}/> {option.label}<small style={{display:'block',color:'var(--trade-muted)'}}>{option.description}</small></label>)}<label className="field">补充说明<input value={custom[i]||''} maxLength={2000} onChange={e=>setCustom({...custom,[i]:e.target.value})}/></label></fieldset>)}<button className="button primary" disabled={busy}>{busy?'提交中…':'提交回答并继续'}</button></div></form>;
}
