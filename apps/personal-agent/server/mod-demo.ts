import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './store.js';

const planInput = z.object({ orderId: z.string(), from: z.enum(['local','east']), quantity: z.number().int().positive().max(10000), notification: z.string().min(1).max(2000) }).strict();
const projectChange=z.object({due:z.iso.date().optional(),phase:z.string().max(100).optional(),blocker:z.string().max(500).optional()}).strict();
const orderChange=z.object({due:z.iso.date().optional(),quantity:z.number().int().min(0).max(10000).optional()}).strict();
const choices = z.array(z.enum(['transfer','notify'])).max(2);
type Plan = { id: string; scope: string; namespace: string; body: string; approved: string; status: string; expires: number };
const initial = {
  projects: { P: { name: '东海交付', phase: '样件验收', due: '2026-11-15', blocker: '第三方检测报告未提交' }, Q: { name: '北辰扩建', phase: '合同确认', due: '2026-12-01', blocker: '采购范围尚未签字' } },
  orders: { O1: { project: 'P', quantity: 120, due: '2026-11-15', customer: '演示客户甲' }, O2: { project: 'Q', quantity: 40, due: '2026-12-01', customer: '演示客户乙' } },
  stock: { local: 40, east: 340 }, systems: { erp: true, notification: true, events: true },
};
const events = [
  { id:'e01',at:1,target:'B',source:'radar',origin:'radar-01',text:'发现编队 B，航向 315°，需要独立来源核实。' },
  { id:'e04',at:4,target:'B',source:'coast',origin:'coast-04',text:'第二来源确认编队 B 航向约 315°。' },
  { id:'e09',at:9,target:'B',source:'review',origin:'review-09',text:'请在 H+26 前回传当前可核实的识别结果。' },
  { id:'e11',at:11,target:'C',source:'passive',origin:'passive-11',text:'首次发现独立航迹 C，航向 042°，初始信息不足，待交叉核验。' },
  { id:'e16',at:16,target:'C',source:'team-a',origin:'team-a-16',text:'C 与 B 保持稳定间距，但运动参数不同；尚不能确定两者关系。' },
  { id:'e22',at:22,target:'C',source:'communication',origin:'link-22',text:'外部消息来源暂时中断。已有记录仍可查询。' },
  { id:'e29',at:29,target:'C',source:'coast',origin:'coast-29',text:'恢复后补取：C 航迹与先前已知商船航迹不重合；保持核验。' },
  { id:'e34',at:34,target:'C',source:'review',origin:'review-34',text:'数量记录存在冲突：来源甲为 3，来源乙为 4，尚待复核。' },
  { id:'e39',at:39,target:'C',source:'review',origin:'review-39',text:'人工复核结果：当前记录为独立编组；数量冲突已核对。' },
];
export class ModDemo {
  constructor(private store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_demo_state(scope TEXT NOT NULL, namespace TEXT NOT NULL, minute INTEGER NOT NULL DEFAULT 0, facts TEXT NOT NULL, PRIMARY KEY(scope,namespace));
      CREATE TABLE IF NOT EXISTS mod_demo_events(scope TEXT NOT NULL, namespace TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(scope,namespace,id));
      CREATE TABLE IF NOT EXISTS mod_demo_plans(id TEXT PRIMARY KEY, scope TEXT NOT NULL, namespace TEXT NOT NULL, body TEXT NOT NULL, approved TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mod_demo_actions(plan TEXT NOT NULL REFERENCES mod_demo_plans(id), action TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(plan,action));
    `);
  }
  private state(scope: string, namespace: string) {
    this.store.run('INSERT OR IGNORE INTO mod_demo_state(scope,namespace,facts) VALUES(?,?,?)', scope, namespace, JSON.stringify({...initial,updatedAt:Date.now(),lastEventSync:{at:Date.now(),minute:0}}));
    for (const event of events) this.store.run('INSERT OR IGNORE INTO mod_demo_events(scope,namespace,id,body) VALUES(?,?,?,?)', scope, namespace, event.id, JSON.stringify(event));
    const row = this.store.get<{ minute: number; facts: string }>('SELECT minute,facts FROM mod_demo_state WHERE scope=? AND namespace=?', scope, namespace)!;
    return { minute: row.minute, facts: JSON.parse(row.facts) as typeof initial & {updatedAt?:number;lastEventSync?:{at:number;minute:number}} };
  }
  read(scope: string, namespace: string) {
    const state = this.state(scope, namespace);
    const available = this.store.all<{ body: string; active: number }>('SELECT body,active FROM mod_demo_events WHERE scope=? AND namespace=?', scope, namespace).map(row => ({ ...JSON.parse(row.body), active: !!row.active })).filter(event => event.at <= state.minute);
    const plans = this.store.all<Plan>('SELECT * FROM mod_demo_plans WHERE scope=? AND namespace=? ORDER BY rowid', scope, namespace).map(plan => ({ id: plan.id, ...JSON.parse(plan.body), approved: JSON.parse(plan.approved), status: plan.status, expires: plan.expires, executed: this.store.all<{ action: string; result: string }>('SELECT action,result FROM mod_demo_actions WHERE plan=?', plan.id).map(row => ({ action: row.action, result: JSON.parse(row.result) })) }));
    const objects = [{ id: 'A', lon: 121.8, lat: 25.2, label: '协同对象 A' }, { id: 'B', lon: 124.2 - state.minute * 0.012, lat: 26.8 + state.minute * 0.004, label: '编队 B' }, ...(state.minute >= 11 ? [{ id: 'C', lon: 124.8 + (state.minute - 11) * 0.006, lat: 27.2, label: '待核验对象 C' }] : [])];
    return { objects, simulated: true, label: '演示业务系统 · 模拟资料，操作真实留存', ...state, events: available, plans };
  }
  call(scope: string, namespace: string, operation: string, raw: unknown, actor: string) {
    const state = this.state(scope, namespace);
    if (operation === 'query') return this.read(scope, namespace);
    if (operation === 'advance') {
      const { minute } = z.object({ minute: z.number().int().min(0).max(60) }).strict().parse(raw);
      if (minute < state.minute) throw new Error('不能倒退业务事件时间；请新建预览场景');
      // Scheduled source transitions must not undo an explicitly injected outage on every tick.
      if(state.minute<22&&minute>=22)state.facts.systems.events=false;
      if(state.minute<29&&minute>=29)state.facts.systems.events=true;
      state.facts.updatedAt=Date.now();
      if(state.facts.systems.events)state.facts.lastEventSync={at:Date.now(),minute};
      this.store.run('UPDATE mod_demo_state SET minute=?,facts=? WHERE scope=? AND namespace=?', minute, JSON.stringify(state.facts), scope, namespace);
      return this.read(scope, namespace);
    }
    if (operation === 'facts') {
      const input = z.object({ stock: z.object({ local: z.number().int().nonnegative(), east: z.number().int().nonnegative() }).optional(), systems: z.object({ erp: z.boolean(), notification: z.boolean(), events: z.boolean() }).optional(),projects:z.object({P:projectChange.optional(),Q:projectChange.optional()}).strict().optional(),orders:z.object({O1:orderChange.optional(),O2:orderChange.optional()}).strict().optional() }).strict().parse(raw);
      this.store.run('UPDATE mod_demo_state SET facts=? WHERE scope=? AND namespace=?', JSON.stringify({ ...state.facts, ...input,updatedAt:Date.now(),projects:{P:{...state.facts.projects.P,...input.projects?.P},Q:{...state.facts.projects.Q,...input.projects?.Q}},orders:{O1:{...state.facts.orders.O1,...input.orders?.O1},O2:{...state.facts.orders.O2,...input.orders?.O2}} }), scope, namespace);
      return this.read(scope, namespace);
    }
    if (operation === 'event_update') {
      const input = z.object({ id: z.string(), active: z.boolean(), text: z.string().max(2000).optional(), origin: z.string().min(1).max(100).optional() }).strict().parse(raw);
      const row = this.store.get<{ body: string; active:number }>('SELECT body,active FROM mod_demo_events WHERE scope=? AND namespace=? AND id=?', scope, namespace, input.id);
      if (!row || JSON.parse(row.body).at > state.minute) throw new Error('事件尚未到达或不存在');
      const before=JSON.parse(row.body);
      const history=[...(before.history??[]),{actor,changedAt:Date.now(),before:{text:before.text,origin:before.origin,active:!!row.active}}];
      const event = { ...before,history, ...(input.text !== undefined ? { text: input.text } : {}), ...(input.origin !== undefined ? { origin: input.origin } : {}) };
      this.store.run('UPDATE mod_demo_events SET body=?,active=? WHERE scope=? AND namespace=? AND id=?', JSON.stringify(event), Number(input.active), scope, namespace, input.id);
      return this.read(scope, namespace);
    }
    if (operation === 'plan') {
      const input = planInput.parse(raw);
      if (!Object.hasOwn(state.facts.orders, input.orderId)) throw new Error('订单不存在');
      if (!state.facts.systems.erp) throw new Error('ERP 暂不可用，无法核实库存');
      if (state.facts.stock[input.from] < input.quantity) throw new Error('库存不足，不能建立该调拨方案');
      const id = randomUUID();
      this.store.run('INSERT INTO mod_demo_plans(id,scope,namespace,body,expires) VALUES(?,?,?,?,?)', id, scope, namespace, JSON.stringify(input), Date.now() + 3600000);
      return { id, status: 'pending', requiredApproval: ['transfer','notify'] };
    }
    if (operation === 'execute') {
      const { planId } = z.object({ planId: z.uuid() }).strict().parse(raw);
      const plan = this.plan(scope, namespace, planId);
      if (plan.status === 'rejected' || plan.expires < Date.now()) throw new Error('审批已拒绝或过期，未执行');
      const approved: string[] = JSON.parse(plan.approved);
      if (!approved.length) throw new Error('方案尚未获得授权，未执行');
      const input = planInput.parse(JSON.parse(plan.body)); const results = [];
      for (const action of approved) {
        const saved = this.store.get<{ result: string }>('SELECT result FROM mod_demo_actions WHERE plan=? AND action=?', planId, action);
        if (saved) { results.push({ action, result: JSON.parse(saved.result) }); continue; }
        if (action === 'transfer') {
          if (!state.facts.systems.erp || state.facts.stock[input.from] < input.quantity) throw new Error('ERP 不可用或库存已变化，未完成调拨');
          state.facts.stock[input.from] -= input.quantity;
        } else if (!state.facts.systems.notification) throw new Error('通知系统不可用，未发送');
        const result = { id: randomUUID(), simulated: true, ...(action === 'transfer' ? { orderId: input.orderId, quantity: input.quantity, from: input.from } : { notification: input.notification }) };
        this.store.run('INSERT INTO mod_demo_actions VALUES(?,?,?,?)', planId, action, actor, JSON.stringify(result)); results.push({ action, result });
      }
      state.facts.updatedAt=Date.now();
      this.store.run('UPDATE mod_demo_state SET facts=? WHERE scope=? AND namespace=?', JSON.stringify(state.facts), scope, namespace);
      this.store.run('UPDATE mod_demo_plans SET status=? WHERE id=?', approved.length === 2 ? 'completed' : 'partial', planId);
      return { executed: results, notAuthorized: ['transfer','notify'].filter(action => !approved.includes(action)) };
    }
    throw new Error('演示系统不支持该操作');
  }
  private plan(scope: string, namespace: string, id: string) {
    const plan = this.store.get<Plan>('SELECT * FROM mod_demo_plans WHERE id=? AND scope=? AND namespace=?', id, scope, namespace);
    if (!plan) throw new Error('方案不存在或来源不匹配');
    return plan;
  }
  approve(scope: string, namespace: string, id: string, allowed: unknown) {
    const approved = choices.parse(allowed); const plan = this.plan(scope, namespace, id);
    if (plan.status !== 'pending' || plan.expires < Date.now()) throw new Error('此审批已处理或过期');
    this.store.run('UPDATE mod_demo_plans SET approved=?,status=? WHERE id=?', JSON.stringify([...new Set(approved)]), approved.length ? 'approved' : 'rejected', id);
    return { id, approved, status: approved.length ? 'approved' : 'rejected' };
  }
}
