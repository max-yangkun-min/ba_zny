// Internal browser QA fixture; Vite's product entry does not include this page.
import { createRoot } from 'react-dom/client';
import { useCallback } from 'react';
import type { ConnectorRules, ConnectorRuleValue } from '@blade-hq/agent-client';
import { ConnectorRulesPanel } from '@blade-hq/agent-react/connectors';
import catalog from './feishu-rules.fixture.json';
import '../../web/styles.css';
import '../../web/settings.css';
import '../../web/connectors.css';

let view = structuredClone({groups:catalog.groups}) as ConnectorRules;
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
