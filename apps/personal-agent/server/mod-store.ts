import { contextText } from './context-text.js';
import { inputContextSource, MOD_CONTEXT_GUIDANCE } from './interface-context.js';
import { checkLayout, mapLayout, savedLayout, reconcileLayout, walkLayout } from '../shared/mod-layout.js';
import { z } from 'zod';
import type { ContextAttachment } from '@blade-hq/agent-client';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import type { Store } from './store.js';
import { MOD_CONTEXT_ID, projectModView, modLayout, modView, type ModView, modConfig, componentDefinition, type ComponentDefinition, type ModComponent, type ModDraft, type Mod, type ModConfig, type ModSelection } from '../shared/mod.js';

export class ModError extends Error {
  constructor(readonly code:'BAD_REQUEST'|'NOT_FOUND',message:string){super(message);}
}
type Row = { id: string; owner: string; revision: number; config: string; archived: number; preference_revision:number|null; preference_view:string|null };
const project = (r: Row): Mod => ({ id:r.id,owner:r.owner,revision:r.revision,config: JSON.parse(r.config), archived: !!r.archived, preferences:{revision:r.preference_revision??0,view:modView.parse(r.preference_view?JSON.parse(r.preference_view):{})} });
export function modContext(data: Record<string, unknown>): ContextAttachment {
  if (data.mod == null) return { id: MOD_CONTEXT_ID, label: '当前工作界面', update_format: 'diff', content: '当前为默认界面，没有选中的 Mod。此前 Mod 的界面状态不是当前选择。', data: { mod: null } };
  return { id: MOD_CONTEXT_ID, label: '当前工作界面', update_format: 'diff', content: `${MOD_CONTEXT_GUIDANCE}\n${contextText(data)}`, data };
}
export function inputModContext(contexts: ContextAttachment[]): ContextAttachment | undefined {
  const source = inputContextSource(contexts);
  if (!source || source.action === 'remove') return undefined;
  if (source.id === MOD_CONTEXT_ID) return source;
  const { mod, states, stateRequestId, deferredInstances } = source.data ?? {};
  return modContext({ mod: mod ?? null, ...(states ? { states } : {}), ...(stateRequestId ? { stateRequestId } : {}), ...(deferredInstances ? { deferredInstances } : {}) });
}
export class ModStore {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_preferences(mod_id TEXT PRIMARY KEY REFERENCES mods(id),revision INTEGER NOT NULL,view TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_activity_sources(activity_id TEXT PRIMARY KEY REFERENCES activity_threads(id) ON DELETE CASCADE,source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_preview_tickets(token_hash TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),draft_id TEXT NOT NULL REFERENCES mod_drafts(id) ON DELETE CASCADE,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_message_sources(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_schedule_sources(schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,context TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_components(id TEXT NOT NULL, version INTEGER NOT NULL, owner TEXT NOT NULL REFERENCES users(id), definition TEXT NOT NULL, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS mod_drafts(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), mod_id TEXT NOT NULL REFERENCES mods(id), base_revision INTEGER NOT NULL, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mods(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), revision INTEGER NOT NULL, config TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS mod_versions(mod_id TEXT NOT NULL REFERENCES mods(id), revision INTEGER NOT NULL, config TEXT NOT NULL, PRIMARY KEY(mod_id,revision));
    `);
  }
  private atomic<T>(fn: () => T): T { return this.store.inTransaction ? fn() : this.store.transaction(fn); }
  context(owner: string, selection?: ModSelection, requestId?: string): ContextAttachment {
    if (!selection) return { id: MOD_CONTEXT_ID, label: '当前工作界面', update_format: 'diff', content: '当前为默认界面，没有选中的 Mod。此前 Mod 的界面状态不是当前选择。', data: { mod: null } };
    const mod = this.view(owner, selection);
    if (mod.archived || mod.revision !== selection.revision) throw new ModError('BAD_REQUEST','Mod 配置已变化，请重新打开后发送');
    const ids = new Set(mod.config.instances.map(i => i.id));
    if (Object.keys(selection.states).some(id => !ids.has(id))) throw new ModError('BAD_REQUEST','界面状态包含不存在的面板');
    const {panels:instances}=projectModView(mod.config,selection.view);
    const visibleIds=new Set(instances.map(i=>i.id));
    let data: Record<string,unknown> = { mod: { id: mod.id, name: mod.config.name, revision: mod.revision, ...(selection.draftId ? { draftId: selection.draftId } : {}), instances, view:selection.view??null }, states: Object.fromEntries(Object.entries(selection.states).filter(([id])=>visibleIds.has(id))) };
    const inline = JSON.stringify(data).length <= 24000 ? modContext(data) : undefined;
    // Markdown can expand nested arrays; budget the rendered text in the same
    // Unicode-character unit as the SDK, keeping the existing defer thresholds.
    if (!inline || Array.from(inline.content).length > 24000) {
      if (!requestId) throw new ModError('BAD_REQUEST','较长界面快照需要原始请求标识');
      // Full state stays in the original command; large panels are read on demand, never truncated.
      data = { mod:{id:mod.id,name:mod.config.name,revision:mod.revision,...(selection.draftId?{draftId:selection.draftId}:{}),instances:instances.map(({config,...instance})=>({...instance,configDeferred:true})),view:selection.view??null}, stateRequestId:requestId, states:Object.fromEntries(Object.entries(selection.states).filter(([id,value])=>visibleIds.has(id)&&JSON.stringify(value).length<=500&&Array.from(contextText(value)).length<=500)), deferredInstances:instances.map(i=>i.id) };
      return modContext(data);
    }
    return inline;
  }
  frozenPanel(owner:string,requestId:string,instanceId:string) {
    const row=this.store.get<{payload:string}>("SELECT payload FROM commands WHERE owner=? AND kind IN ('user','answer') AND json_extract(payload,'$.messageId')=?",owner,requestId);
    const selection:ModSelection|undefined=row?JSON.parse(row.payload).modSource:undefined;
    if(!selection)throw new ModError('NOT_FOUND','原始界面快照不存在或无权访问');
    const current=this.get(owner,selection.id);
    const saved=selection.draftId?this.draft(owner,selection.draftId):this.store.get<{config:string}>('SELECT config FROM mod_versions WHERE mod_id=? AND revision=?',selection.id,selection.revision);
    if(!saved)throw new ModError('NOT_FOUND','原始界面版本不存在');
    const config=typeof saved.config==='string'?JSON.parse(saved.config):saved.config;
    const mod={...current,revision:selection.revision,config};
    const instance=projectModView(mod.config,selection.view).panels.find(i=>i.id===instanceId);
    if(!instance)throw new ModError('NOT_FOUND','原始界面中没有这个可见面板');
    return {requestId,modId:mod.id,revision:mod.revision,draftId:selection.draftId,instance,state:selection.states[instanceId]??null};
  }
  activityContext(owner: string, activityId: string): ContextAttachment | undefined {
    const row = this.store.get<{ payload: string }>('SELECT c.payload FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE r.owner=? AND r.activity_id=? ORDER BY c.rowid LIMIT 1', owner, activityId);
    return row ? inputModContext(JSON.parse(row.payload).contextAttachments ?? []) : undefined;
  }
  preferences(owner:string,id:string) {
    this.get(owner,id);
    const row=this.store.get<{revision:number;view:string}>('SELECT revision,view FROM mod_preferences WHERE mod_id=?',id);
    return {revision:row?.revision??0,view:modView.parse(row?JSON.parse(row.view):{})};
  }
  savePreferences(owner:string,id:string,revision:number,value:ModView) {
    const view=modView.parse(value);if(view.layout)view.layout=savedLayout(view.layout);const mod=this.get(owner,id);if(view.layout)checkLayout(view.layout,mod.config.instances.map(i=>i.id));const ids=new Set(mod.config.instances.map(i=>i.id));
    if ([...view.hidden,...view.order,...Object.keys(view.sizes),...(view.activeTab?[view.activeTab]:[])].some(id=>!ids.has(id))) throw new Error('显示偏好包含不存在的面板');
    return this.atomic(()=>{
      if(this.preferences(owner,id).revision!==revision)throw new Error('显示偏好已被其他窗口修改，请刷新后重试');
      this.store.run('INSERT INTO mod_preferences VALUES(?,?,?) ON CONFLICT(mod_id) DO UPDATE SET revision=excluded.revision,view=excluded.view',id,revision+1,JSON.stringify(view));
      this.store.event(owner,'mods'); return {revision:revision+1,view};
    });
  }
  previewTicket(owner: string, draftId: string) {
    this.draft(owner,draftId); const token = randomBytes(32).toString('base64url');
    this.store.run('DELETE FROM mod_preview_tickets WHERE expires<?',Date.now());
    this.store.run('INSERT INTO mod_preview_tickets VALUES(?,?,?,?)',createHash('sha256').update(token).digest('hex'),owner,draftId,Date.now()+30*60000);
    return token;
  }
  previewAccess(token: string) {
    const row = this.store.get<{owner:string;draft_id:string}>('SELECT owner,draft_id FROM mod_preview_tickets WHERE token_hash=? AND expires>?',createHash('sha256').update(token).digest('hex'),Date.now());
    if (!row) throw new Error('预览链接无效或已过期，请让助手重新获取');
    return { owner:row.owner,draft:this.draft(row.owner,row.draft_id) };
  }
  private sourceData(context: ContextAttachment) {
    return JSON.stringify(context.data?.mod == null ? null : z.object({ id:z.uuid(),name:z.string(),revision:z.number().int().positive(),draftId:z.uuid().optional() }).parse(context.data.mod));
  }
  recordActivitySource(activityId: string, context: ContextAttachment) {
    this.store.run('INSERT OR IGNORE INTO mod_activity_sources VALUES(?,?)',activityId,this.sourceData(context));
  }
  messageSource(owner: string, messageId: string) {
    return this.store.get<{ source:string }>('SELECT s.source FROM mod_message_sources s JOIN messages m ON m.id=s.message_id WHERE m.owner=? AND m.id=?', owner, messageId);
  }
  recordMessageSource(owner: string, messageId: string, context: ContextAttachment) {
    const source = this.sourceData(context);
    this.store.run('INSERT INTO mod_message_sources(message_id,source) SELECT id,? FROM messages WHERE owner=? AND id=? ON CONFLICT(message_id) DO UPDATE SET source=excluded.source', source, owner, messageId);
  }
  saveScheduleSource(owner: string, scheduleId: string) {
    const context = inputModContext(this.store.inputContexts(owner));
    if (context) this.store.run('INSERT INTO mod_schedule_sources VALUES(?,?)', scheduleId, JSON.stringify(context));
  }
  scheduleContext(owner: string, scheduleId: string): ContextAttachment[] {
    const row = this.store.get<{ context:string }>('SELECT m.context FROM mod_schedule_sources m JOIN schedules s ON s.id=m.schedule_id WHERE s.owner=? AND s.id=?', owner, scheduleId);
    return row ? [JSON.parse(row.context)] : [];
  }
  component(owner: string, id: string, version: number): ModComponent {
    const row = this.store.get<{ definition: string }>('SELECT definition FROM mod_components WHERE owner=? AND id=? AND version=?', owner, id, version);
    if (!row) throw new Error('组件版本不存在或无权访问');
    return { id, version, ...JSON.parse(row.definition) };
  }
  saveComponent(owner: string, value: Omit<ComponentDefinition, 'services'> & { services?: ComponentDefinition['services'] }, id: string = randomUUID()) {
    const definition = componentDefinition.parse(value);
    return this.atomic(() => {
      const previous = this.store.get<{ owner: string; version: number }>('SELECT owner,version FROM mod_components WHERE id=? ORDER BY version DESC LIMIT 1', id);
      if (previous && previous.owner !== owner) throw new Error('无权修改该组件');
      const version = (previous?.version ?? 0) + 1;
      this.store.run('INSERT INTO mod_components VALUES(?,?,?,?)', id, version, owner, JSON.stringify(definition));
      return { id, version, ...definition };
    });
  }
  checkConfig(owner: string, config: ModConfig) {
    if (JSON.stringify(config).length > 64000) throw new Error('Mod 配置过大');
    for (const instance of config.instances) {
      if (instance.dataSource) this.store.modData.access(owner, instance.dataSource);
      if (['notes','map','game'].includes(instance.component)) {
        if (instance.version !== 1) throw new Error('内置组件版本不存在');
      } else { const component=this.component(owner,instance.component,instance.version); if(instance.dataSource&&this.store.modData.access(owner,instance.dataSource).format!==component.dataFormat)throw new Error('组件不能读取此数据格式，请保留原版本'); }
    }
  }
  drafts(owner: string): ModDraft[] {
    return this.store.all<{ id: string; mod_id: string; base_revision: number; config: string }>('SELECT * FROM mod_drafts WHERE owner=? ORDER BY rowid DESC', owner).map(row => ({ id: row.id, modId: row.mod_id, baseRevision: row.base_revision, config: JSON.parse(row.config) }));
  }
  draft(owner: string, id: string): ModDraft {
    const row = this.store.get<{ id: string; mod_id: string; base_revision: number; config: string }>('SELECT * FROM mod_drafts WHERE owner=? AND id=?', owner, id);
    if (!row) throw new ModError('NOT_FOUND','草稿不存在或无权访问');
    return { id: row.id, modId: row.mod_id, baseRevision: row.base_revision, config: JSON.parse(row.config) };
  }
  saveDraft(owner: string, modId: string, revision: number, value: ModConfig) {
    const mod = this.get(owner, modId); const config = modConfig.parse(value); this.checkConfig(owner, config);
    if (mod.revision !== revision) throw new Error('Mod 已被修改，请重新读取');
    const id = randomUUID();
    this.store.run('INSERT INTO mod_drafts VALUES(?,?,?,?,?)', id, owner, modId, revision, JSON.stringify(config));
    this.store.event(owner, 'mods'); return this.draft(owner, id);
  }
  view(owner: string, selection: ModSelection): Mod {
    const mod = this.get(owner, selection.id);
    if (!selection.draftId) return mod;
    const draft = this.draft(owner, selection.draftId);
    if (draft.modId !== mod.id || draft.baseRevision !== selection.revision) throw new ModError('BAD_REQUEST','草稿来源不匹配');
    return { ...mod, revision: draft.baseRevision, config: draft.config };
  }
  enable(owner: string, draftId: string) {
    const draft = this.draft(owner, draftId);
    return this.update(owner, draft.modId, draft.baseRevision, draft.config);
  }
  list(owner: string) { return this.store.all<Row>('SELECT m.*,p.revision preference_revision,p.view preference_view FROM mods m LEFT JOIN mod_preferences p ON p.mod_id=m.id WHERE m.owner=? ORDER BY m.rowid', owner).map(project); }
  get(owner: string, id: string) {
    const row = this.store.get<Row>('SELECT m.*,p.revision preference_revision,p.view preference_view FROM mods m LEFT JOIN mod_preferences p ON p.mod_id=m.id WHERE m.owner=? AND m.id=?', owner, id);
    if (!row) throw new ModError('NOT_FOUND','Mod 不存在或无权访问');
    return project(row);
  }
  create(owner: string, value: ModConfig) {
    const parsed = modConfig.parse(value); this.checkConfig(owner, parsed);
    const config = JSON.stringify(parsed); const id = randomUUID();
    this.atomic(() => {
      this.store.run('INSERT INTO mods(id,owner,revision,config) VALUES(?,?,1,?)', id, owner, config);
      this.store.run('INSERT INTO mod_versions VALUES(?,1,?)', id, config);
    });
    this.store.event(owner, 'mods'); return this.get(owner, id);
  }
  clone(owner:string,config:ModConfig,retained:readonly string[]=[]){
    return this.atomic(()=>{
      const datasets=new Map<string,string>();const keep=new Set(retained);
      const instanceIds=new Map(config.instances.map(i=>[i.id,randomUUID()]));
      const instances=config.instances.map(instance=>{
        let dataSource=instance.dataSource;
        if(dataSource&&keep.has(dataSource))this.store.modData.access(owner,dataSource);
        else if(dataSource){
          const source=this.store.get<{format:string}>('SELECT format FROM mod_datasets WHERE id=?',dataSource);
          if(!source)throw new Error('源数据定义不存在');
          if(!datasets.has(dataSource))datasets.set(dataSource,this.store.modData.create(owner,`${config.name} · ${instance.title}`.slice(0,100),source.format).id);
          dataSource=datasets.get(dataSource)!;
        }
        return {...instance,id:instanceIds.get(instance.id)!,...(dataSource?{dataSource}:{})};
      });
      const layout=typeof config.layout==='string'?config.layout:mapLayout(config.layout,n=>({...n,content:n.content&&'instance'in n.content?{instance:instanceIds.get(n.content.instance)!}:n.content}));
      return this.create(owner,{...config,layout,instances});
    });
  }
  copy(owner:string,id:string){const source=this.get(owner,id);this.checkConfig(owner,source.config);return this.clone(owner,{...source.config,name:`${source.config.name} 副本`.slice(0,100)});}
  update(owner: string, id: string, revision: number, value: ModConfig) {
    const parsed = modConfig.parse(value); this.checkConfig(owner, parsed);
    const config = JSON.stringify(parsed);
    this.atomic(() => {
      const current = this.get(owner, id);
      if (current.revision !== revision) throw new Error('Mod 已被修改，请刷新后重试');
      for(const next of parsed.instances){
        const previous=current.config.instances.find(i=>i.id===next.id);if(!previous)continue;
        if(previous.component!==next.component)throw new Error('若是改进现有组件，请沿用原组件保存新版本并保持面板标识；更换组件请使用新面板标识，原面板状态没有删除');
        if(['notes','map','game'].includes(next.component))continue;
        const before=this.component(owner,previous.component,previous.version);const after=this.component(owner,next.component,next.version);
        if(before.stateFormat!==after.stateFormat)throw new Error('新版本不能读取已有状态，请保留原面板并创建新实例；旧内容没有清空');
      }
      const ids=new Set(parsed.instances.map(i=>i.id));
      const oldOrder=current.config.instances.filter(i=>ids.has(i.id)).map(i=>i.id);const common=new Set(oldOrder);
      const reordered=JSON.stringify(oldOrder)!==JSON.stringify(parsed.instances.filter(i=>common.has(i.id)).map(i=>i.id));
      const pref=current.preferences;
      const layoutChanged=JSON.stringify(current.config.layout)!==JSON.stringify(parsed.layout)||current.config.instances.some(i=>!parsed.instances.some(n=>n.id===i.id))||(typeof parsed.layout==='string'&&parsed.instances.some(i=>!current.config.instances.some(n=>n.id===i.id)));
      const reconciled=pref.view.layout?reconcileLayout(modLayout(current.config),modLayout(parsed),pref.view.layout):undefined;
      let zoom:string|undefined;if(reconciled){checkLayout(reconciled,parsed.instances.map(i=>i.id));walkLayout(reconciled,n=>{if(n.id===pref.view.zoom)zoom=n.id;});}
      const view={...pref.view,...(layoutChanged?{layout:reconciled,zoom}:{}),activeTab:pref.view.activeTab&&ids.has(pref.view.activeTab)?pref.view.activeTab:undefined,hidden:pref.view.hidden.filter(id=>ids.has(id)),order:reordered?[]:pref.view.order.filter(id=>ids.has(id)),sizes:Object.fromEntries(Object.entries(pref.view.sizes).filter(([id])=>ids.has(id)))};
      if(pref.revision&&JSON.stringify(view)!==JSON.stringify(pref.view))this.store.run('UPDATE mod_preferences SET revision=revision+1,view=? WHERE mod_id=?',JSON.stringify(view),id);

      this.store.run('UPDATE mods SET revision=revision+1,config=? WHERE id=?', config, id);
      this.store.run('INSERT INTO mod_versions VALUES(?,?,?)', id, revision + 1, config);
    });
    this.store.event(owner, 'mods'); return this.get(owner, id);
  }
  restore(owner: string, id: string, revision: number, target: number) {
    this.get(owner, id);
    const old = this.store.get<{ config: string }>('SELECT config FROM mod_versions WHERE mod_id=? AND revision=?', id, target);
    if (!old) throw new Error('版本不存在');
    const config: ModConfig = JSON.parse(old.config);
    return this.update(owner, id, revision, config);
  }
  archive(owner: string, id: string, archived: boolean) {
    this.get(owner, id);
    this.store.run('UPDATE mods SET archived=? WHERE id=?', Number(archived), id); this.store.event(owner, 'mods');
  }
}
