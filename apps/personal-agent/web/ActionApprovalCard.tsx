import { createRequestId } from './request-id';
import { useEffect, useState } from 'react';
import { ActionApprovalCard as SharedActionApprovalCard, approvalDecisionMessage } from '@blade-hq/agent-react';
import type { ActionApproval } from '@blade-hq/agent-client';
import { api } from './api';

export function ActionApprovalCard({messageId,approval}:{messageId:string;approval:ActionApproval}) {
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');
 const [refreshed,setRefreshed]=useState<ActionApproval>();
 const current=refreshed?.id===approval.id && refreshed.revision>=approval.revision ? refreshed : approval;
 useEffect(()=>setError(''),[approval.id,approval.revision]);
 const submit=async(approve:boolean)=>{
  if(busy)return;
  setBusy(true);setError('');
  try {
   const result=await api.decideAction.mutate({messageId,approvalId:current.id,revision:current.revision,digest:current.digest,requestId:createRequestId(),approve});
   setRefreshed(result.approval);
  }
  catch(error) {
   const code=(error as {data?:{code?:string}})?.data?.code;
   if(code==='CONFLICT') {
    try {
     const latest=await api.actionApproval.query({approvalId:current.id});
     setRefreshed(latest);setError(approvalDecisionMessage(latest.state,approve));
    } catch {setError('暂时无法刷新确认记录，请刷新页面核对决定是否已保存。')}
   } else setError(code==='FORBIDDEN' ? '只有所有者本人可以决定，请使用本人账号重新登录。' : code==='UNAUTHORIZED' ? '登录已失效，请重新登录后核对确认记录。' : '暂时无法确认决定是否已保存，请刷新确认记录后核对。');
  }
  finally{setBusy(false)}
 };
 return <div className="confirmation-card"><SharedActionApprovalCard item={current} busy={busy} onDecide={submit} />{error&&<p role="alert" className="confirmation-error">{error}</p>}</div>;
}
