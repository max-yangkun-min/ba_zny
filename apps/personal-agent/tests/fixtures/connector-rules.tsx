// Internal browser QA fixture; Vite's product entry does not include this page.
import { createRoot } from 'react-dom/client';
import { useCallback } from 'react';
import type { ConnectorRules, ConnectorRuleValue } from '@blade-hq/agent-client';
import { ConnectorRulesPanel } from '@blade-hq/agent-react/connectors';
import '../../web/styles.css';
import '../../web/settings.css';
import '../../web/connectors.css';

let view: ConnectorRules = {groups:[
 {id:'send',label:'发送消息',description:'发送群消息、回复已有消息',default:'ask',current:'ask',tools:['message_send','message_reply'],tool_details:[{name:'message_send',label:'发送消息'},{name:'message_reply',label:'回复消息'}],category:'im',category_name:'消息',authorization:'authorized'},
 {id:'reactions',label:'表情回应',description:'添加或撤回表示收到的表情',default:'ask',current:'allow',tools:['im_reactions_create','im_reactions_delete'],tool_details:[{name:'im_reactions_create',label:'添加表情回应'},{name:'im_reactions_delete',label:'撤回表情回应'}],category:'im',category_name:'消息',authorization:'required'},
 {id:'calendar',label:'删除日程',description:'从日历移除已安排的日程',default:'ask',current:'off',tools:['calendar_delete'],tool_details:[{name:'calendar_delete',label:'删除日程'}],category:'calendar',category_name:'日历',authorization:'required'},
]};
function Preview() {
 const read=useCallback(async () => structuredClone(view),[]);
 const update=useCallback(async (set: Record<string, ConnectorRuleValue>) => {
  if (new URLSearchParams(location.search).has('fail')) throw new Error('fixture failure');
  view={groups:view.groups.map(group => ({...group,current:set[group.id] ?? group.current}))};
  return structuredClone(view);
 },[]);
 return <div className="mod-workspace" data-theme={new URLSearchParams(location.search).has('light') ? 'light' : 'dark'}><main className="modal settings-dialog" data-slot="dialog-content" style={{display:'block',position:'static',width:'100%',height:'auto',padding:24,color:'var(--color-copy)',background:'hsl(var(--popover))',minHeight:'100vh'}}><ConnectorRulesPanel read={read} update={update} className="pa-connector-rules" /></main></div>;
}
createRoot(document.getElementById('root')!).render(<Preview />);
