import { z } from 'zod';
import { ModDemo } from './mod-demo.js';
import { createHash, randomUUID } from 'node:crypto';
import { modActionInput, modChanges, type ModActionInput, type ModBinding, type ModDataSnapshot, type ModOperation } from '../shared/mod.js';
import type { Store } from './store.js';
import { executeModLogic } from './mod-execution.js';

type Dataset = { id: string; owner: string; name: string; format: string };
export class ModData {
  readonly demo: ModDemo;
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_datasets(id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, format TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_data_grants(dataset TEXT NOT NULL REFERENCES mod_datasets(id), viewer TEXT NOT NULL REFERENCES users(id), writable INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(dataset,viewer));
      CREATE TABLE IF NOT EXISTS mod_records(dataset TEXT NOT NULL REFERENCES mod_datasets(id), namespace TEXT NOT NULL, collection TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(dataset,namespace,collection,key));
      CREATE TABLE IF NOT EXISTS mod_data_revisions(dataset TEXT NOT NULL REFERENCES mod_datasets(id), namespace TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(dataset,namespace));
      CREATE TABLE IF NOT EXISTS mod_action_receipts(owner TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(owner,request_id));
      CREATE TABLE IF NOT EXISTS mod_operations(id INTEGER PRIMARY KEY,dataset TEXT NOT NULL REFERENCES mod_datasets(id),namespace TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS mod_operations_source ON mod_operations(dataset,namespace,id);
      CREATE INDEX IF NOT EXISTS mod_operations_request ON mod_operations(dataset,namespace,json_extract(body,'$.requestId'));
    `);
    this.demo = new ModDemo(store);
  }
  create(owner: string, name: string, format = '1') {
    if (!name.trim() || name.length > 100 || !format || format.length > 50) throw new Error('数据源名称或格式无效');
    const id = randomUUID(); this.store.run('INSERT INTO mod_datasets VALUES(?,?,?,?)', id, owner, name, format);
    return this.access(owner, id);
  }
  access(owner: string, id: string, write = false) {
    const dataset = this.store.get<Dataset>('SELECT * FROM mod_datasets WHERE id=?', id);
    const grant = this.store.get<{ writable: number }>('SELECT writable FROM mod_data_grants WHERE dataset=? AND viewer=?', id, owner);
    const organization = this.store.get<{ writable: number }>('SELECT max(g.writable) writable FROM mod_org_data_grants g JOIN mod_organization_members m ON m.organization=g.organization WHERE g.dataset=? AND m.user_id=?', id, owner);
    const allowed = grant && (!write || !!grant.writable) || organization && organization.writable !== null && (!write || !!organization.writable);
    if (!dataset || dataset.owner !== owner && !allowed) throw new Error('无权访问或修改该业务数据');
    return dataset;
  }
  private changed(owner:string,dataset:string|undefined,namespace:string) {
    const viewers=dataset&&namespace==='live'?this.store.all<{owner:string}>(`SELECT owner FROM mod_datasets WHERE id=?
      UNION SELECT viewer owner FROM mod_data_grants WHERE dataset=?
      UNION SELECT m.user_id owner FROM mod_org_data_grants g JOIN mod_organization_members m ON m.organization=g.organization WHERE g.dataset=?`,dataset,dataset,dataset):[{owner}];
    for(const viewer of viewers)this.store.event(viewer.owner,'mod-data');
  }
  binding(owner: string, input: ModBinding) {
    const mod = this.store.mods.get(owner, input.modId);
    const taskSource=!!this.store.ledger.source.getStore();
    if (mod.archived && !taskSource) throw new Error('Mod 已归档，不能发起新的界面操作');
    const config = input.draftId ? this.store.mods.view(owner, { id: input.modId, revision: input.revision, draftId: input.draftId, states: {} }).config
      : JSON.parse(this.store.get<{ config: string }>('SELECT config FROM mod_versions WHERE mod_id=? AND revision=?', mod.id, input.revision)?.config ?? 'null') as typeof mod.config | null;
    const instance = config?.instances.find(i => i.id === input.instanceId);
    if (!instance || !taskSource && !input.draftId && !mod.config.instances.some(i => i.id === input.instanceId)) throw new Error('面板已卸载或来源版本不存在');
    const component = ['notes','map','game'].includes(instance.component) ? undefined : this.store.mods.component(owner, instance.component, instance.version);
    const namespace = input.draftId ? `preview:${input.draftId}` : 'live';
    if (instance.dataSource) {
      const dataset = this.access(owner, instance.dataSource);
      if (component && component.dataFormat !== dataset.format) throw new Error('组件与业务数据格式不兼容');
    }
    return { instance, component, namespace };
  }
  snapshot(owner: string, binding: ModBinding, operationRequestId?:string): ModDataSnapshot {
    const { instance, component, namespace } = this.binding(owner, binding);
    if (!instance.dataSource) return { id: null, revision: 0, records: {} };
    const operations=this.store.all<{body:string}>(`SELECT body FROM mod_operations WHERE dataset=? AND namespace=?${operationRequestId?" AND json_extract(body,'$.requestId')=?":''} ORDER BY id DESC LIMIT 20`,instance.dataSource,namespace,...(operationRequestId?[operationRequestId]:[])).map(row=>JSON.parse(row.body) as ModOperation);
    return { ...this.read(owner, instance.dataSource, namespace), operations, ...(component?.services.includes('demo-business') ? { demo: this.demo.read(instance.dataSource, namespace) } : {}) };
  }
  read(owner: string, dataset: string, namespace = 'live') {
    const source=this.access(owner, dataset);
    const rows = this.store.all<{ collection: string; key: string; value: string }>('SELECT collection,key,value FROM mod_records WHERE dataset=? AND namespace=? ORDER BY collection,key LIMIT 201', dataset, namespace);
    if (rows.length > 200) throw new Error('数据量超过面板快照上限，请将业务资料分为更小的数据源');
    const records: Record<string, Record<string, unknown>> = Object.create(null);
    for (const row of rows) { records[row.collection] ??= Object.create(null); records[row.collection][row.key] = JSON.parse(row.value); }
    const revision = this.store.get<{ revision: number }>('SELECT revision FROM mod_data_revisions WHERE dataset=? AND namespace=?', dataset, namespace)?.revision ?? 0;
    if (JSON.stringify(records).length > 512000) throw new Error('业务快照过大，请减少单次查询资料');
    return { id: dataset, name:source.name, scope:namespace, revision, records };
  }
  approveDemo(owner: string, binding: ModBinding, planId: string, allowed: unknown, fromUI = false) {
    const { instance, component, namespace } = this.binding(owner, binding);
    if (!instance.dataSource || !component?.services.includes('demo-business')) throw new Error('面板未接入演示业务系统');
    const dataset=instance.dataSource;
    this.access(owner, dataset, true);
    const operation={requestId:`approval:${planId}`,binding,action:'approval',actor:owner,planId};
    try { return this.store.transaction(() => {
      const result = this.demo.approve(dataset, namespace, planId, allowed);
      this.store.run('INSERT INTO mod_data_revisions VALUES(?,?,1) ON CONFLICT(dataset,namespace) DO UPDATE SET revision=revision+1', dataset, namespace);
      this.recordOperation(dataset,namespace,{...operation,time:Date.now(),status:'succeeded',approved:result.approved}, fromUI); return result;
    }); }catch(error){this.recordOperation(dataset,namespace,{...operation,time:Date.now(),status:'failed',error:(error instanceof Error?error.message:String(error)).slice(0,2000)});throw error;}
  }
  private recordOperation(dataset:string,namespace:string,operation:ModOperation & { changes?: unknown }, fromUI = false) {
    const mod = this.store.mods.get(operation.actor, operation.binding.modId);
    const config = operation.binding.draftId ? this.store.mods.draft(operation.actor, operation.binding.draftId).config
      : JSON.parse(this.store.get<{config: string}>('SELECT config FROM mod_versions WHERE mod_id=? AND revision=?', mod.id, operation.binding.revision)!.config) as typeof mod.config;
    const panel = config.instances.find(item => item.id === operation.binding.instanceId);
    const result = this.store.run('INSERT INTO mod_operations(dataset,namespace,body) VALUES(?,?,?)',dataset,namespace,JSON.stringify({ ...operation, modName: config.name, panelTitle: panel?.title ?? '业务面板', dataset, namespace, source: fromUI ? 'ui' : 'agent' }));
    if (fromUI && operation.status === 'succeeded') this.store.uiEvents.record(operation.actor, null, { modOperation: Number(result.lastInsertRowid) });
    this.changed(operation.actor,dataset,namespace);
  }
  private receipt(owner: string, input: ModActionInput, digest: string) {
    const row = this.store.get<{ digest: string; result: string }>('SELECT digest,result FROM mod_action_receipts WHERE owner=? AND request_id=?', owner, input.requestId);
    if (!row) return;
    if (row.digest !== digest) throw new Error('requestId 已用于另一业务动作');
    return JSON.parse(row.result) as { result: unknown; revision: number };
  }
  async invoke(owner: string, raw: ModActionInput, signal?: AbortSignal, fromUI = false) {
    const input = modActionInput.parse(raw); const bound = this.binding(owner, input.binding);
    const action = bound.component && Object.hasOwn(bound.component.actions, input.action) ? bound.component.actions[input.action] : undefined;
    if (!action) throw new Error('此组件没有声明该动作');
    if (bound.instance.dataSource) this.access(owner, bound.instance.dataSource, action.write);
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const saved = this.receipt(owner, input, digest); if (saved) return saved;
    let planId:string|undefined;
    let factChanges: unknown;
    let mutated = false;
    const audit=(status:ModOperation['status'],error?:string)=>{
      if(!action.write||!bound.instance.dataSource)return;
      const operation:ModOperation={requestId:input.requestId,binding:input.binding,action:input.action,actor:owner,time:Date.now(),status,...(planId?{planId}:{}),...(error?{error:error.slice(0,2000)}:{})};
      this.recordOperation(bound.instance.dataSource,bound.namespace,{...operation, ...(factChanges ? {changes: factChanges} : {})}, fromUI && mutated);
    };
    try {
    const data = this.snapshot(owner, input.binding);
    const output = z.object({ result:z.unknown().optional(),changes:modChanges.optional(),service:z.unknown().optional() }).strict().parse(await executeModLogic(action.code, { args: input.args, data, config: bound.instance.config }, signal));
    const changes = modChanges.parse(output.changes ?? []);
    const service = output.service === undefined ? undefined : z.object({ operation: z.enum(['query','plan','execute','advance','facts','event_update']), args: z.unknown() }).strict().parse(output.service);
    if(service?.operation==='execute')planId=z.object({planId:z.uuid()}).parse(service.args).planId;
    if (service && (!bound.instance.dataSource || !bound.component?.services.includes('demo-business'))) throw new Error('组件未获准使用演示业务系统');
    if (service && service.operation !== 'query' && !action.write) throw new Error('此动作没有演示业务写入权限');
    if (changes.length && (!action.write || !bound.instance.dataSource)) throw new Error('此动作没有数据写入权限');
    return this.store.transaction(() => {
      if (signal?.aborted) throw new Error('业务动作已取消');
      if (bound.instance.dataSource) this.access(owner, bound.instance.dataSource, action.write);
      const repeated = this.receipt(owner, input, digest); if (repeated) return repeated;
      // UI removal/archiving does not cancel an accepted action; resource revocation still does.
      const latest = bound.instance.dataSource ? this.read(owner,bound.instance.dataSource,bound.namespace) : {revision:0};
      if (latest.revision !== (input.expectedRevision ?? data.revision)) throw new Error('业务数据已变化，请刷新后重新判断');
      const dataset = bound.instance.dataSource;
      factChanges = changes.map(change => ({ ...change, operation: change.op === 'delete' ? '删除' : '保存', before: data.records[change.collection]?.[change.key] ?? null }));
      if (service && service.operation !== 'query') factChanges = { records: factChanges, businessAction: service.operation, before: data.demo };
      for (const change of changes) {
        if (change.op === 'put') this.store.run('INSERT INTO mod_records VALUES(?,?,?,?,?) ON CONFLICT(dataset,namespace,collection,key) DO UPDATE SET value=excluded.value', dataset!, bound.namespace, change.collection, change.key, JSON.stringify(change.value));
        else this.store.run('DELETE FROM mod_records WHERE dataset=? AND namespace=? AND collection=? AND key=?', dataset!, bound.namespace, change.collection, change.key);
      }
      if (changes.length) this.read(owner, dataset!, bound.namespace);
      mutated = changes.length > 0 || !!service && service.operation !== 'query';
      const revision = latest.revision + (mutated ? 1 : 0);
      if (mutated) this.store.run('INSERT INTO mod_data_revisions VALUES(?,?,?) ON CONFLICT(dataset,namespace) DO UPDATE SET revision=excluded.revision', dataset!, bound.namespace, revision);
      const serviceResult = service ? this.demo.call(dataset!, bound.namespace, service.operation, service.args, owner) : undefined;
      const result = { result: serviceResult ?? output.result ?? null, revision };
      this.store.run('INSERT INTO mod_action_receipts VALUES(?,?,?,?)', owner, input.requestId, digest, JSON.stringify(result));
      audit('succeeded');
      return result;
    });
    } catch(error) { audit('failed',error instanceof Error?error.message:String(error));throw error; }
  }
}
