import type { ConnectorAuthorization } from "@blade-hq/agent-client"

export function ConnectorAuthorizationProgress({result,onCheck,busy}:{result:ConnectorAuthorization["authorization_result"];onCheck:()=>void;busy:boolean}) {
 if(!result || result.status==='complete' || result.status==='waiting') return null
 let manualURL:string|undefined
 try {const url=new URL(result.manual_url||'');if(url.protocol==='https:'&&url.hostname==='open.feishu.cn'&&!url.username&&!url.password&&!url.port&&/^\/app(?:\/[^/]+\/auth)?$/.test(url.pathname)) manualURL=url.href} catch {}
 return <output className="block space-y-2 rounded-lg border p-4 text-sm">
  <span className="block">{result.status==='partial'?'部分权限已生效，本次操作所需权限尚未补齐':'本次操作所需权限尚未生效'}</span>
  <span className="block">{result.next_action}</span>
  {result.missing_permissions.map(item=><span key={`${item.identity}:${item.scope}`} className="block break-all text-xs">{item.identity==='bot'?'应用身份':'本人身份'} · {item.scope}</span>)}
  {result.mode==='manual'&&manualURL&&<a className="block underline" href={manualURL} target="_blank" rel="noopener noreferrer">打开飞书权限管理</a>}
  <button type="button" className="underline disabled:opacity-50" disabled={busy} onClick={onCheck}>我已处理，重新核验</button>
 </output>
}
