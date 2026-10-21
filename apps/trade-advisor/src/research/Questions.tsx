import {useState} from 'react';
import type {ResearchQuestion,QuestionAnswer} from '../../shared/research';
import {ArtifactContent} from '../artifacts/Renderer';
import {api,rid,useResource} from '../v2/api';
export function ResearchQuestions({researchId,questions,active,onUpdated}:{researchId:string;questions:ResearchQuestion[];active:boolean;onUpdated:()=>void}){
  return <>{questions.map(q=><Question key={q.toolCallId} researchId={researchId} question={q} active={active} onUpdated={onUpdated}/>)}</>;
}
function Question({researchId,question:q,active,onUpdated}:{researchId:string;question:ResearchQuestion;active:boolean;onUpdated:()=>void}){
  const [answer,setAnswer]=useState<QuestionAnswer>({selections:{},custom:{}}),[busy,setBusy]=useState(false),[error,setError]=useState(''),[requestId]=useState(rid);
  const complete=q.questions.every((_,i)=>answer.selections[i]?.length||answer.custom[i]?.trim());
  return <section className="research-question"><h3>{q.state==='answered'?'已提交的确认':'需要你的补充或确认'}</h3>{q.state!=='pending'?<><p role="status">{q.state==='answered'?'回答已记录，本轮继续执行。':'回答回执正在核对，请勿重复提交。可等待刷新，或停止本轮后继续创作。'}</p>{q.questions.map((item,i)=><p key={i}><strong>{item.question}</strong><br/>{[...(q.answer?.selections[i]||[]).map(n=>item.options[n]?.label),q.answer?.custom[i]].filter(Boolean).join('；')}</p>)}</>:<><p className="form-help">提交后继续当前执行，原策略和研究归属保持不变。</p><fieldset disabled={!active||busy}>{q.questions.map((item,i)=>{const options=item.options.map((o,n)=>`${n+1}. ${o.label}${o.description?' · '+o.description:''}`);return <div key={i}><ArtifactContent researchId={researchId} content={{type:'choices',question:item.question,multiple:item.multiSelect,options}} onChoice={(_,selected)=>setAnswer(old=>({...old,selections:{...old.selections,[i]:selected.map(text=>options.indexOf(text))}}))}/><label className="field">其他回答或补充<textarea rows={2} maxLength={4000} value={answer.custom[i]||''} onChange={e=>setAnswer(old=>({...old,custom:{...old.custom,[i]:e.target.value}}))}/></label></div>;})}</fieldset>{!active&&<p className="form-help">本轮已经结束，问题保留供回看。</p>}{error&&<p className="notice red" role="alert">{error}</p>}<button className="button primary" disabled={!active||busy||!complete} onClick={async()=>{setBusy(true);setError('');try{await api('/api/workspace/research/'+encodeURIComponent(researchId)+'/answers','POST',{toolCallId:q.toolCallId,...answer,requestId});onUpdated();}catch(e){setError(e instanceof Error?e.message:'回答未能提交');}finally{setBusy(false);}}}>{busy?'正在提交…':'确认选择并继续本轮'}</button></>}</section>;
}
export function ResearchQuestionPanel({researchId,active}:{researchId:string;active:boolean}){
  const questions=useResource<ResearchQuestion[]>('/api/workspace/research/'+encodeURIComponent(researchId)+'/questions',active?2000:0);
  return <>{questions.error&&<p role="alert" className="notice red">{questions.error}</p>}<ResearchQuestions researchId={researchId} questions={questions.data||[]} active={active} onUpdated={()=>void questions.reload()}/></>;
}
