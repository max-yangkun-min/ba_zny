import {useState} from 'react';
import {MarkdownContent} from '@blade-hq/agent-react';

/** Presentation only: keep the saved reply and its business meaning intact. */
export default function StrategyReply({text}:{text:string}){
  const [collapsed,setCollapsed]=useState(false),[copyState,setCopyState]=useState('');
  const long=text.length>700||text.split('\n').length>18;
  async function copy(){
    try{
      if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text);
      else{
        // The private HTTP deployment does not expose the secure Clipboard API.
        const field=document.createElement('textarea'),focused=document.activeElement as HTMLElement|null;
        field.value=text;field.readOnly=true;field.style.cssText='position:fixed;left:-9999px;top:0';document.body.appendChild(field);
        try{field.select();if(!document.execCommand('copy'))throw new Error('copy unavailable');}
        finally{field.remove();focused?.focus({preventScroll:true});}
      }
      setCopyState('已复制回复');
    }
    catch{setCopyState('复制未成功，请选中文字复制');}
  }
  return <div className="strategy-reply">
    <div className="strategy-reply-tools"><span>策略说明</span><div>{long&&<button type="button" className="text-button" aria-expanded={!collapsed} onClick={()=>setCollapsed(value=>!value)}>{collapsed?'展开全文':'收起回复'}</button>}<button type="button" className="text-button" onClick={()=>void copy()}>复制回复</button></div></div>
    {collapsed?<div className="strategy-reply-collapsed"><p>完整回复已收起，包含策略规则、假设及待确认内容。</p><button type="button" className="button" onClick={()=>setCollapsed(false)}>展开全文 ↓</button></div>:<MarkdownContent className="strategy-reply-markdown" components={{pre:({children})=><pre>{children}</pre>,code:({children})=><code>{children}</code>}}>{text}</MarkdownContent>}
    {copyState&&<p className="strategy-reply-copy-status" role="status" aria-live="polite">{copyState}</p>}
  </div>;
}
