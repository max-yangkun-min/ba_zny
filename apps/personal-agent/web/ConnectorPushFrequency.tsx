import {FeishuForwardingSettings} from './FeishuForwardingSettings';
import {useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api';
import {PushFrequencySettings} from './PushFrequencySettings';

/** Both settings surfaces read the same PA projection of SW options and status. */
export function ConnectorPushFrequency({connector,onError}:{connector:string;onError?:(message:string)=>void}) {
  const cache=useQueryClient();
  const [error,setError]=useState('');
  const endpoints=useQuery({queryKey:['pushTokens'],queryFn:()=>api.pushTokens.query()});
  const report=(message:string)=>{setError(message);onError?.(message)};
  const refresh=()=>cache.invalidateQueries({queryKey:['pushTokens']});
  const frequency=useMutation({
    mutationFn:(input:{connectionId:string;item?:string;value?:string;ack_reaction?:boolean})=>api.setPushFrequency.mutate({connector,...input}),
    onSuccess:()=>report(''),
    onError:e=>report(e.message),
    onSettled:()=>refresh(),
  });
  const endpoint=endpoints.data?.tokens.find(item=>item.managed && item.connector_name===connector);
  const readError=endpoints.error?.message || endpoint?.push_settings_error;
  return <>
    {connector==='connector.builtin.feishu' && <FeishuForwardingSettings/>}
    {endpoints.isPending && <p role="status">正在读取推送频率…</p>}
    {endpoint?.push_settings && <PushFrequencySettings connector={connector} settings={endpoint.push_settings} state={endpoint.managed_state}
      pending={frequency.isPending} onChange={(item,value)=>frequency.mutate({connectionId:endpoint.connection_id!,item,value})}
      onAckChange={ack_reaction=>frequency.mutate({connectionId:endpoint.connection_id!,ack_reaction})} />}
    {error && !onError && <p className="push-frequency-error" role="alert">{error}</p>}
    {readError && <p className="push-frequency-error" role="alert">{readError}<button type="button" disabled={endpoints.isFetching} onClick={()=>void refresh()}>重新读取</button></p>}
  </>;
}
