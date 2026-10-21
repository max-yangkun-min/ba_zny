import './questions.css';
import {useState} from 'react';
import type {ResearchQuestion,QuestionAnswer} from '../../shared/research';
import {ArtifactContent} from '../artifacts/Renderer';
import {api,rid,useResource} from '../v2/api';

type Continuation = {onContinue?:(text:string,requestId:string)=>Promise<void>};
export function ResearchQuestions({researchId,questions,active,onUpdated,onContinue}:{researchId:string;questions:ResearchQuestion[];active:boolean;onUpdated:()=>void}&Continuation){
  return <>{questions.map(q=><Question key={q.toolCallId} researchId={researchId} question={q} active={active} onUpdated={onUpdated} onContinue={onContinue}/>)}</>;
}
function Question({researchId,question:q,active,onUpdated,onContinue}:{researchId:string;question:ResearchQuestion;active:boolean;onUpdated:()=>void}&Continuation){
  const [answer,setAnswer]=useState<QuestionAnswer>({selections:{},custom:{}}),[busy,setBusy]=useState(false),[error,setError]=useState(''),[requestId]=useState(rid);
  const canAnswer=active||!!onContinue;
  const complete=q.questions.every((_,i)=>answer.selections[i]?.length||answer.custom[i]?.trim());
  async function submit(){
    setBusy(true);setError('');
    try{
      if(!active&&onContinue){
        const text=q.questions.map((item,i)=>item.question+'：'+[...(answer.selections[i]||[]).map(n=>item.options[n].label),answer.custom[i]?.trim()].filter(Boolean).join('；')).join('\n');
        if(text.length>8000)throw new Error('合并后的回答超过8000字，请缩短补充内容后重试。');
        await onContinue(text,requestId);
      }else{
        await api('/api/workspace/research/'+encodeURIComponent(researchId)+'/answers','POST',{toolCallId:q.toolCallId,...answer,requestId});
      }
      onUpdated();
    }catch(e){setError(e instanceof Error?e.message:'回答未能提交');}
    finally{setBusy(false);}
  }
  return <section className="research-question">
    <h3>{q.state==='answered'?'已提交的确认':'需要你的补充或确认'}</h3>
    {q.state!=='pending'?<>
      <p role="status">{q.state==='answered'?'回答已记录，本轮继续执行。':'回答回执正在核对，请勿重复提交。可等待刷新，或停止本轮后继续创作。'}</p>
      {q.questions.map((item,i)=><p key={i}><strong>{item.question}</strong><br/>{[...(q.answer?.selections[i]||[]).map(n=>item.options[n]?.label),q.answer?.custom[i]].filter(Boolean).join('；')}</p>)}
    </>:<>
      <p className="form-help">{active?'提交后继续当前执行，原策略和研究归属保持不变。':onContinue?'本轮已经结束。选择或补充回答后，可在当前策略对话中继续创作。':'本轮已经结束，问题保留供回看。'}</p>
      <fieldset disabled={!canAnswer||busy}>
        {q.questions.map((item,i)=>{
          const options=item.options.map((o,n)=>`${n+1}. ${o.label}${o.description?' · '+o.description:''}`);
          return <div key={i}>
            <ArtifactContent researchId={researchId} content={{type:'choices',question:item.question,multiple:item.multiSelect,options}} onChoice={(_,selected)=>setAnswer(old=>({...old,selections:{...old.selections,[i]:selected.map(text=>options.indexOf(text))}}))}/>
            <label className="field">其他回答或补充<textarea rows={2} maxLength={4000} value={answer.custom[i]||''} onChange={e=>setAnswer(old=>({...old,custom:{...old.custom,[i]:e.target.value}}))}/></label>
          </div>;
        })}
      </fieldset>
      {error&&<p className="notice red" role="alert">{error}</p>}
      <button className="button primary" disabled={!canAnswer||busy||!complete} onClick={()=>void submit()}>{busy?'正在提交…':active?'确认选择并继续本轮':onContinue?'按以上回答继续创作':'本轮已结束'}</button>
    </>}
  </section>;
}
export function ResearchQuestionPanel({researchId,active}:{researchId:string;active:boolean}){
  const questions=useResource<ResearchQuestion[]>('/api/workspace/research/'+encodeURIComponent(researchId)+'/questions',active?2000:0);
  return <>{questions.error&&<p role="alert" className="notice red">{questions.error}</p>}<ResearchQuestions researchId={researchId} questions={questions.data||[]} active={active} onUpdated={()=>void questions.reload()}/></>;
}
