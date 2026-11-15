import { z } from 'zod';
import type { Engine } from './engine.js';
import { FEISHU, effectiveRules, readQuestionnaire, topicOf, type Questionnaire } from './connector-questionnaire.js';
import { setPushFrequency } from './managed-push.js';
export const questionnaireAnswers = z.record(z.string(), z.object({value:z.string().min(1).max(100),text:z.string().max(300).optional()}).strict());
type Answers = z.infer<typeof questionnaireAnswers>;
function obsoleteRules(rules: ReturnType<Engine['store']['rules']>, definition: Questionnaire) {
  const topics=new Set(definition.questions.flatMap(q=>q.topic ? [q.topic] : []));
  return rules.filter(r=>r.source===FEISHU && !topics.has(topicOf(r.text)));
}
export async function questionnaireView(engine: Engine, owner: string, definition: Questionnaire) {
  const rules=engine.store.rules(owner);
  const answers: Answers={};
  const settings=engine.store.userPreferences(owner);
  let ack: boolean | undefined;
  let reactionError: string | undefined;
  try { const settings=await engine.blade.client(owner).connectors.pushSettings(FEISHU); if (settings.available) ack=settings.ack_reaction; else reactionError=settings.reason; }
  catch { reactionError='表情偏好暂时无法读取；提交时将按你的选择保存。'; }
  for (const question of definition.questions) {
    const saved=question.topic ? rules.find(r=>r.source===FEISHU && topicOf(r.text)===question.topic) : undefined;
    const option=question.options.find(o=>question.topic ? saved?.text === `${question.topic}：${o.rule}` : o.setting_value === (question.setting==='ack_reaction' ? ack : settings[question.setting!]));
    answers[question.id]={value: saved ? option?.value ?? 'current' : option?.value ?? question.default};
    if(saved && !option) for(const candidate of question.options.filter(o=>o.text && o.rule?.includes('{text}'))) {
      const [before,after]=candidate.rule!.split('{text}');
      const prefix=`${question.topic}：${before}`;
      if(saved.text.startsWith(prefix) && saved.text.endsWith(after)) answers[question.id]={value:candidate.value,text:saved.text.slice(prefix.length,after ? -after.length : undefined)};
    }
  }
  return {definition,answers,rules:effectiveRules(engine.store,owner,definition),obsoleteRules:obsoleteRules(rules,definition),reactionError};
}
export async function saveQuestionnaire(engine: Engine, owner: string, input: Answers, signal?: AbortSignal) {
  const definition=await readQuestionnaire(engine.blade.client(owner),signal);
  const rules=engine.store.rules(owner);
  if (Object.keys(input).length !== definition.questions.length) throw new Error('请完成全部连接设置');
  // Validate the whole form before any side effect; a retained custom rule comes from storage.
  const changes=definition.questions.map(q=>{
    const answer=input[q.id];
    const saved=q.topic ? rules.find(r=>r.source===FEISHU && topicOf(r.text)===q.topic) : undefined;
    const option=q.options.find(o=>o.value===answer?.value);
    if (!option && !(answer?.value==='current' && saved)) throw new Error(`请选择${q.title}`);
    if (option?.text && !answer.text?.trim()) throw new Error(`请填写${q.title}`);
    const text=q.topic ? (option ? `${q.topic}：${option.rule!.replace('{text}',answer.text?.trim() ?? '')}` : saved!.text) : undefined;
    return {q,option,text};
  });
  const failures: Array<{id:string;title:string;message:string}>=[];
  const saved: string[]=[];
  for (const {q,option,text} of changes) {
    try {
      if (q.topic) engine.store.transaction(()=>{
        const matches=engine.store.rules(owner).filter(r=>r.source===FEISHU && topicOf(r.text)===q.topic);
        if (matches[0]) { if(matches[0].text!==text) engine.store.updateRule(owner,matches[0].id,text!); }
        else engine.store.addRule(owner,text!,FEISHU);
        for (const duplicate of matches.slice(1)) engine.store.deleteRule(owner,duplicate.id);
      });
      else if(q.setting==='ack_reaction') await setPushFrequency(engine,owner,{connector:FEISHU,ack_reaction:option!.setting_value as boolean},signal);
      else if(q.setting==='feishuMessageSync') engine.store.saveUserPreferences(owner,{feishuMessageSync:option!.setting_value});
      else throw new Error('此设置暂不可用');
      saved.push(q.id);
    } catch(error) { failures.push({id:q.id,title:q.title,message:error instanceof Error ? error.message : '保存失败，请重试'}); }
  }
  // Retire connector-owned legacy rules only once every current rule topic
  // is saved. Independent remote settings may still report partial failure.
  const removedRules=engine.store.transaction(()=>{
    if(changes.some(({q})=>q.topic && !saved.includes(q.id))) return [];
    const obsolete=obsoleteRules(engine.store.rules(owner),definition);
    for(const rule of obsolete) engine.store.deleteRule(owner,rule.id);
    return obsolete;
  });
  engine.store.event(owner,'rules');engine.wake();
  return {saved,failures,removedRules};
}
