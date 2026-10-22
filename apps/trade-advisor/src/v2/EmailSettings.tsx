import {useState} from 'react';
import {api,useResource} from './api';
import {Notice} from './components';

type Configuration={enabled:boolean;keyConfigured:boolean;domain:string};
export function EmailSettings({admin}:{admin:boolean}){
  const identity=useResource<{address:string;name:string;enabled:boolean}>('/api/email/identity');
  return <section className="panel" aria-label="助手邮箱" style={{marginTop:24}}>
    <div className="panel-head"><h2>助手邮箱</h2></div><div className="panel-body">
      {identity.loading&&<p>正在读取发件地址…</p>}
      {identity.error&&<Notice error>{identity.error}</Notice>}
      {identity.data&&<><p>{identity.data.name} · {identity.data.address}</p><Notice>{identity.data.enabled?'可在对话中让助手发送邮件和研究附件。':'邮件发送尚未启用，请联系管理员。'}此地址暂不接收回复。</Notice></>}
      {admin&&<AdminEmailSettings onSaved={identity.reload}/>}
    </div>
  </section>;
}
function AdminEmailSettings({onSaved}:{onSaved:()=>Promise<void>}){
  const settings=useResource<Configuration>('/api/email/settings');
  const [enabled,setEnabled]=useState<boolean|null>(null),[apiKey,setApiKey]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
  if(settings.loading)return <p>正在读取邮件设置…</p>;
  if(!settings.data)return <Notice error>{settings.error}</Notice>;
  return <><hr className="divider"/><h3>邮件发送配置</h3>
    <Notice>管理员共享配置。通过 Resend 发送，发信域名为 {settings.data.domain}。请使用 Full access 权限的密钥以支持发送及投递查询。</Notice>
    <label className="field" style={{flexDirection:'row',alignItems:'center',margin:'20px 0'}}><input className="h-4 w-4" type="checkbox" checked={enabled??settings.data.enabled} disabled={busy} onChange={e=>{setEnabled(e.target.checked);setSaved(false);}}/> 启用邮件发送</label>
    <label className="field" style={{marginBottom:20}}>邮件服务密钥<input type="password" autoComplete="new-password" disabled={busy} value={apiKey} placeholder={settings.data.keyConfigured?'已配置，留空保留；填写新密钥以替换':'填写 Resend API key'} onChange={e=>{setApiKey(e.target.value);setSaved(false);}}/></label>
    {error&&<Notice error>{error}</Notice>}{saved&&<output role="status">邮件设置已保存</output>}
    <button className="button primary" type="button" disabled={busy} onClick={async()=>{
      setBusy(true);setError('');setSaved(false);
      try{await api('/api/email/settings','PATCH',{enabled:enabled??settings.data!.enabled,...(apiKey.trim()?{apiKey:apiKey.trim()}:{})});setApiKey('');setEnabled(null);await Promise.all([settings.reload(),onSaved()]);setSaved(true);}
      catch(e){setError((e as Error).message);}finally{setBusy(false);}
    }}>{busy?'保存中…':'保存邮件设置'}</button>
  </>;
}
