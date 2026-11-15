import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api';
import {FormSelect} from './FormSelect';
const modeHint={all:'助手发给你的每条消息都会同步。',needed:'只同步助手问你问题、等你拍板、任务做完这三类消息。',off:'消息只留在 PA，不发到飞书。'} as const;
export function FeishuForwardingSettings() {
 const cache=useQueryClient();
 const state=useQuery({queryKey:['feishuForwarding'],queryFn:()=>api.feishuForwarding.query(),refetchInterval:15000});
 const update=useMutation({mutationFn:(mode:'off'|'needed'|'all')=>api.setFeishuForwarding.mutate({mode}),onSuccess:()=>{void cache.invalidateQueries({queryKey:['feishuForwarding']});void cache.invalidateQueries({queryKey:['connectorQuestionnaire']})}});
 return <section><h3>PA 消息同步到飞书</h3>
  <p>助手在 PA 里发给你的消息，飞书机器人会私聊给你发一份。在飞书里回复那条消息，助手也能收到。</p>
  {state.data && <FormSelect label="同步到飞书" value={state.data.mode} disabled={update.isPending} options={[{value:'all',label:'全部同步'},{value:'needed',label:'只同步需要我处理的'},{value:'off',label:'不同步'}]} onValueChange={value=>update.mutate(value as 'off'|'needed'|'all')}/>}
  {state.data && <p>{modeHint[state.data.mode]}</p>}
  {update.isSuccess && <output>已保存</output>}
  {state.data?.lastError && <p role="alert">最近一条消息没能同步到飞书：{state.data.lastError}</p>}
  {(state.error || update.error) && <p role="alert">{(state.error ?? update.error)?.message}</p>}
 </section>;
}
