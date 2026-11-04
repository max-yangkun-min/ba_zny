import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint, HandoffRule } from '../shared/blueprint';
import { api } from './api';

const ACTION: Record<string, string> = { approve: '确认', decide: '拍板', provide_info: '补充信息' };
const WHEN: Record<string, string> = {
  amount_gte: '金额达到阈值', first_external_reply: '首次对外回复', abandon: '放弃事项',
  stage: '进入指定阶段', confidence_lt: '置信度不足',
};

type WhenKind = HandoffRule['when']['kind'];
interface FormState {
  id: string;
  label: string;
  why: string;
  ask: string;
  action: HandoffRule['action'];
  whenKind: WhenKind;
  stageId: string;
  amountField: string;
  amountValue: string;
  confidence: string;
}

const emptyForm = (blueprint: Blueprint): FormState => ({
  id: `rule-${crypto.randomUUID()}`,
  label: '',
  why: '',
  ask: '',
  action: 'approve',
  whenKind: 'stage',
  stageId: blueprint.flow.stages[0]?.id ?? '',
  amountField: blueprint.capability.itemTypes[0]?.fields[0]?.key ?? 'amount',
  amountValue: '30000',
  confidence: '0.6',
});

export function WorkbenchRules({ blueprint }: { blueprint: Blueprint }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<HandoffRule | null>(null);
  const [form, setForm] = useState<FormState>(() => emptyForm(blueprint));
  const [error, setError] = useState('');
  const members = useQuery({ queryKey: ['workbench', 'members', blueprint.id], queryFn: () => api.workbench.members.query({ id: blueprint.id }) });
  const org = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });
  const names = new Map((org.data?.people ?? []).map(person => [person.id, person.displayName]));
  const rules = blueprint.capability.rules;

  const save = useMutation({
    mutationFn: (next: HandoffRule[]) => api.workbench.updateConfig.mutate({ id: blueprint.id, rules: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['blueprint', blueprint.id] });
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      setOpen(false);
      setEditing(null);
      setError('');
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '保存失败'),
  });

  const openNew = () => { setEditing(null); setForm(emptyForm(blueprint)); setError(''); setOpen(true); };
  const openEdit = (rule: HandoffRule) => {
    setEditing(rule);
    setForm({
      id: rule.id, label: rule.label, why: rule.why, ask: rule.ask, action: rule.action,
      whenKind: rule.when.kind,
      stageId: rule.when.kind === 'stage' ? rule.when.stageId : blueprint.flow.stages[0]?.id ?? '',
      amountField: rule.when.kind === 'amount_gte' ? rule.when.field : blueprint.capability.itemTypes[0]?.fields[0]?.key ?? 'amount',
      amountValue: rule.when.kind === 'amount_gte' ? String(rule.when.value) : '30000',
      confidence: rule.when.kind === 'confidence_lt' ? String(rule.when.value) : '0.6',
    });
    setError('');
    setOpen(true);
  };

  const submit = () => {
    if (!form.label.trim() || !form.why.trim() || !form.ask.trim()) { setError('名称、原因和问题都要填写'); return; }
    let when: HandoffRule['when'];
    if (form.whenKind === 'stage') when = { kind: 'stage', stageId: form.stageId };
    else if (form.whenKind === 'amount_gte') when = { kind: 'amount_gte', field: form.amountField, value: Number(form.amountValue) || 0 };
    else if (form.whenKind === 'confidence_lt') when = { kind: 'confidence_lt', value: Number(form.confidence) || 0.6 };
    else when = { kind: form.whenKind };
    const rule: HandoffRule = { id: form.id, label: form.label.trim(), why: form.why.trim(), ask: form.ask.trim(), action: form.action, approver: 'owner', when };
    save.mutate(editing ? rules.map(item => item.id === editing.id ? rule : item) : [...rules, rule]);
  };

  const remove = (id: string) => save.mutate(rules.filter(rule => rule.id !== id));

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet">
            <h2>规则与权限</h2>
            <p>规则只作用于「{blueprint.name}」；成员权限也按这份工作台单独设置。</p>
          </div>
          <button className="btn pri sm" onClick={openNew}>＋ 添加规则</button>
        </div>

        <h4 style={{ margin: '18px 0 8px' }}>规则（{rules.length}）</h4>
        <div className="members-table">
          <div className="rule-row head"><span>规则</span><span>什么时候触发</span><span>要你做什么</span><span>动作</span><span /></div>
          {!rules.length ? <div className="empty" style={{ padding: 24 }}>这份工作台还没有规则。</div> : null}
          {rules.map(rule => (
            <div className="rule-row" key={rule.id}>
              <span><b>{rule.label}</b><em>{rule.id}</em></span>
              <span>{WHEN[rule.when.kind] ?? rule.when.kind}{rule.when.kind === 'amount_gte' ? ` ≥ ${rule.when.value}` : ''}</span>
              <span>{rule.ask}</span>
              <span>{ACTION[rule.action] ?? rule.action}</span>
              <span className="rule-actions"><button className="btn sm" onClick={() => openEdit(rule)}>编辑</button><button className="btn sm" disabled={save.isPending} onClick={() => remove(rule.id)}>删除</button></span>
            </div>
          ))}
        </div>

        <h4 style={{ margin: '24px 0 8px' }}>权限</h4>
        <div className="perm-grid">
          <div><span>可使用</span><b>{members.data?.length ?? 0} 人</b><em>{(members.data ?? []).map(row => names.get(row.member_id) ?? row.member_id).join('、') || '尚未分配'}</em></div>
          <div><span>可发布</span><b>管理员</b><em>普通成员不能发布，只能使用分配给自己的工作台</em></div>
          <div><span>外部确认</span><b>链接 / 代为确认</b><em>外部卡点不要求登录，生成一次性链接或由成员代为确认</em></div>
        </div>

        {open ? (
          <div className="modal-mask" onClick={() => setOpen(false)}>
            <div className="modal" onClick={event => event.stopPropagation()}>
              <div className="modal-hd"><div><h2>{editing ? '编辑规则' : '添加规则'}</h2><p>规则只写入当前工作台。</p></div><button className="close" onClick={() => setOpen(false)}>×</button></div>
              <div className="cfg-form">
                <label>规则名称<input value={form.label} onChange={event => setForm({ ...form, label: event.target.value })} placeholder="例如：报价超过 30 万需我确认" /></label>
                <label>什么时候触发
                  <select value={form.whenKind} onChange={event => setForm({ ...form, whenKind: event.target.value as WhenKind })}>
                    <option value="stage">进入指定阶段</option>
                    <option value="amount_gte">金额达到阈值</option>
                    <option value="first_external_reply">首次对外回复</option>
                    <option value="confidence_lt">置信度不足</option>
                    <option value="abandon">放弃事项</option>
                  </select>
                </label>
                {form.whenKind === 'stage' ? <label>阶段<select value={form.stageId} onChange={event => setForm({ ...form, stageId: event.target.value })}>{[...blueprint.flow.stages].sort((a, b) => a.order - b.order).map(stage => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></label> : null}
                {form.whenKind === 'amount_gte' ? <div className="cfg-row"><label>金额字段<input value={form.amountField} onChange={event => setForm({ ...form, amountField: event.target.value })} /></label><label>阈值<input type="number" value={form.amountValue} onChange={event => setForm({ ...form, amountValue: event.target.value })} /></label></div> : null}
                {form.whenKind === 'confidence_lt' ? <label>低于置信度<input type="number" step="0.1" value={form.confidence} onChange={event => setForm({ ...form, confidence: event.target.value })} /></label> : null}
                <label>动作<select value={form.action} onChange={event => setForm({ ...form, action: event.target.value as HandoffRule['action'] })}><option value="approve">确认</option><option value="decide">拍板</option><option value="provide_info">补充信息</option></select></label>
                <label>为什么要人确认<textarea value={form.why} onChange={event => setForm({ ...form, why: event.target.value })} placeholder="业务原因" /></label>
                <label>要问用户什么<textarea value={form.ask} onChange={event => setForm({ ...form, ask: event.target.value })} placeholder="例如：确认这笔报价吗？" /></label>
                {error ? <div className="login-error">{error}</div> : null}
              </div>
              <div className="modal-ft"><span>规则只影响当前工作台</span><div><button className="btn" onClick={() => setOpen(false)}>取消</button><button className="btn pri" disabled={save.isPending} onClick={submit}>{save.isPending ? '保存中…' : '保存规则'}</button></div></div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
