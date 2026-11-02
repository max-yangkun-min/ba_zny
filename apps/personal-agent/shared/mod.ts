import { layoutNode, checkLayout, visibleLayoutInstances, walkLayout, type LayoutNode } from './mod-layout.js';
export const MOD_CONTEXT_ID = 'pa-mod';
import { z } from 'zod';

export const modInstance = z.object({
  id: z.uuid(), component: z.string().min(1).max(100), version: z.number().int().positive(),
  title: z.string().trim().min(1).max(100), config: z.record(z.string(), z.unknown()).default({}),
  dataSource: z.uuid().optional(),
}).strict();
export const modConfig = z.object({
  name: z.string().trim().min(1).max(100), layout: z.union([z.enum(['columns', 'rows', 'tabs']),layoutNode]),
  theme: z.enum(['light', 'dark']).default('light'), instances: z.array(modInstance).max(24),
}).strict().superRefine((c,ctx)=>{if(new Set(c.instances.map(i=>i.id)).size!==c.instances.length)ctx.addIssue({code:'custom',message:'面板标识重复'});if(typeof c.layout!=='string')try{checkLayout(c.layout,c.instances.map(i=>i.id));}catch(e){ctx.addIssue({code:'custom',message:(e as Error).message});}});
export type ModConfig = z.infer<typeof modConfig>;
export interface Mod { id: string; owner: string; revision: number; config: ModConfig; archived: boolean; preferences: {revision:number;view:ModView} }
export const modView = z.object({
  expanded:z.boolean().default(false), activeTab:z.uuid().optional(), hidden:z.array(z.uuid()).max(24).default([]), order:z.array(z.uuid()).max(24).default([]),
  layout:layoutNode.optional(), zoom:z.string().max(100).optional(),
  sizes:z.record(z.string(),z.number().min(0).max(100)).default({}),
}).strict();
export type ModView = z.infer<typeof modView>;
export function projectModView(config:ModConfig,view?:Pick<ModView,'hidden'|'order'|'activeTab'|'layout'|'zoom'>) {
  const rank=(id:string)=>{const index=view?.order.indexOf(id)??-1;return index<0?999:index;};
  const ordered=config.instances.slice().sort((a,b)=>rank(a.id)-rank(b.id));
  const tree=view?.layout??(typeof config.layout==='string'?undefined:config.layout);
  let projected=tree;if(tree&&view?.zoom)walkLayout(tree,n=>{if(n.id===view.zoom)projected=n;});
  const visible=projected?new Set(visibleLayoutInstances(projected)):undefined;
  const shown=ordered.filter(i=>!view?.hidden.includes(i.id)&&(!visible||visible.has(i.id)));
  const activeTab=shown.find(i=>i.id===view?.activeTab)?.id??shown[0]?.id;
  return {ordered,shown,activeTab,panels:!tree&&config.layout==='tabs'?shown.filter(i=>i.id===activeTab):shown};
}
export const modSelection = z.object({
  id: z.uuid(), revision: z.number().int().positive(), draftId: z.uuid().optional(), view: modView.optional(), preferenceRevision:z.number().int().nonnegative().optional(),
  states: z.record(z.string(), z.unknown()).refine(s => Object.keys(s).length <= 24 && Object.values(s).every(value => JSON.stringify(value)?.length <= 24000), '单个面板状态过大或面板过多'),
}).strict();
export type ModSelection = z.infer<typeof modSelection>;

export const componentDefinition = z.object({
  services: z.array(z.literal('demo-business')).max(1).default([]),
  name: z.string().trim().min(1).max(100), view: z.string().min(1).max(128000),
  stateFormat: z.string().min(1).max(50).default('1'), dataFormat: z.string().min(1).max(50).default('1'),
  actions: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.object({
    code: z.string().min(1).max(128000), write: z.boolean().default(false),
    description: z.string().max(500).default(''),
  }).strict()).default({}),
}).strict().refine(value => Object.keys(value.actions).length <= 32, '动作数量过多');
export type ComponentDefinition = z.infer<typeof componentDefinition>;
export interface ModComponent extends ComponentDefinition { id: string; version: number }
export interface ModDraft { id: string; modId: string; baseRevision: number; config: ModConfig }
export function resolveModSelection(base: Mod | undefined, selection: ModSelection | undefined, draft?: ModDraft): Mod | undefined {
  if (!base || base.archived || selection?.id!==base.id) return undefined;
  if (!selection.draftId) return base;
  return draft?.id===selection.draftId && draft.modId===base.id ? {...base,config:draft.config,revision:draft.baseRevision} : undefined;
}


export const modBinding = z.object({
  modId: z.uuid(), revision: z.number().int().positive(), instanceId: z.uuid(), draftId: z.uuid().optional(),
}).strict();
export type ModBinding = z.infer<typeof modBinding>;
export const modActionInput = z.object({
  binding: modBinding, action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), args: z.unknown(),
  requestId: z.string().min(8).max(160), expectedRevision: z.number().int().nonnegative().optional(),
}).strict();
export type ModActionInput = z.infer<typeof modActionInput>;
export const modChanges = z.array(z.discriminatedUnion('op', [
  z.object({ op: z.literal('put'), collection: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), key: z.string().min(1).max(160), value: z.unknown().refine(v => v !== undefined && JSON.stringify(v).length <= 64000, '记录过大') }).strict(),
  z.object({ op: z.literal('delete'), collection: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), key: z.string().min(1).max(160) }).strict(),
])).max(50);

export interface DemoPlanView {
  id: string; from: string; quantity: number; notification: string; status: string;
  approved: string[]; executed: { action: string; result?: unknown }[];
}
export interface DemoSnapshot {
  simulated: boolean; label: string; minute: number; facts: unknown;
  events: { id: string; at: number; target: string; source: string; origin: string; text: string; active: boolean; history?: {actor:string;changedAt:number;before:{text:string;origin:string;active:boolean}}[] }[];
  plans: DemoPlanView[];
}
export interface ModOperation { requestId:string; binding:ModBinding; action:string; actor:string; time:number; status:'succeeded'|'failed'; planId?:string; approved?:('transfer'|'notify')[]; error?:string }
export interface ModDataSnapshot { id: string | null; name?:string; scope?:string; revision: number; records: Record<string, Record<string, unknown>>; demo?: DemoSnapshot; operations?:ModOperation[] }
export interface ModSource { id: string; name: string; revision: number; draftId?: string }

export function modLayout(config:ModConfig,view?:ModView):LayoutNode{
 if(view?.layout)return view.layout;if(typeof config.layout!=='string')return config.layout;
 const children=projectModView(config,view).ordered.map(i=>({id:i.id,type:'block' as const,title:i.title,content:{instance:i.id},hidden:view?.hidden.includes(i.id),...(view?.sizes[i.id]?{size:{weight:view.sizes[i.id]}}:{})}));
 const business:LayoutNode=children.length?{id:'business',type:config.layout==='columns'?'row':config.layout==='rows'?'column':'stack',children,active:view?.activeTab,size:{weight:2}}:{id:'empty',type:'block',content:{host:'files'},size:{weight:2}};
 return{id:'root',type:'row',gap:12,padding:12,children:[{id:'assistant',type:'block',title:'助手',content:{host:'chat'},size:{weight:1},min:280},...(children.length?[business]:[])]};
}
