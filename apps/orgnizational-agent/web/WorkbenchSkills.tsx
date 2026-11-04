import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Blueprint, SkillRef } from '../shared/blueprint';
import { api } from './api';
import { SkillDetailModal } from './SkillDetail';

const SOURCE: Record<string, string> = { skill_library: '公司技能库', generated: '对话生成', builtin: '内置' };

interface LibrarySkill {
  id: string;
  name: string;
  description: string;
  source: 'Hub' | '内置' | '本地';
  installed: boolean;
}

const toRef = (skill: LibrarySkill): SkillRef => ({
  id: skill.id,
  name: skill.name,
  source: skill.source === '内置' ? 'builtin' : skill.source === '本地' ? 'generated' : 'skill_library',
});

export function WorkbenchSkills({ blueprint }: { blueprint: Blueprint }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [stageId, setStageId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<SkillRef[]>([]);
  const [stageSelected, setStageSelected] = useState<SkillRef[]>([]);
  const [error, setError] = useState('');
  const [skillDetail, setSkillDetail] = useState<string | null>(null);
  const library = useQuery({ queryKey: ['skills'], queryFn: () => api.skills.list.query({}), enabled: open || Boolean(stageId) });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['blueprint', blueprint.id] });
    void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
  };
  const save = useMutation({
    mutationFn: (skills: SkillRef[]) => api.workbench.updateConfig.mutate({ id: blueprint.id, skills }),
    onSuccess: () => { invalidate(); setOpen(false); setError(''); },
    onError: reason => setError(reason instanceof Error ? reason.message : '保存失败'),
  });
  const saveStage = useMutation({
    mutationFn: (input: { stageId: string; skills: SkillRef[] }) => api.workbench.setStepSkills.mutate({ id: blueprint.id, ...input }),
    onSuccess: () => { invalidate(); setStageId(null); setError(''); },
    onError: reason => setError(reason instanceof Error ? reason.message : '保存失败'),
  });
  const openPicker = () => { setSelected(blueprint.capability.skills); setSearch(''); setError(''); setOpen(true); };
  const toggle = (skill: LibrarySkill) => {
    setSelected(current => current.some(item => item.id === skill.id) ? current.filter(item => item.id !== skill.id) : [...current, toRef(skill)]);
  };
  const openStage = (id: string) => {
    const stage = blueprint.flow.stages.find(item => item.id === id);
    setStageSelected((stage?.skills ?? []).map(skillId => blueprint.capability.skills.find(skill => skill.id === skillId) ?? { id: skillId, name: skillId, source: 'generated' as const }));
    setSearch('');
    setError('');
    setStageId(id);
  };
  const toggleStage = (skill: LibrarySkill) => {
    setStageSelected(current => current.some(item => item.id === skill.id) ? current.filter(item => item.id !== skill.id) : [...current, toRef(skill)]);
  };

  const rows = ((library.data?.skills ?? []) as LibrarySkill[]).filter(skill => {
    const keyword = search.trim().toLowerCase();
    return !keyword || `${skill.name} ${skill.id} ${skill.description}`.toLowerCase().includes(keyword);
  });
  const usage = new Map<string, string[]>();
  for (const stage of blueprint.flow.stages) {
    for (const id of stage.skills ?? []) usage.set(id, [...(usage.get(id) ?? []), stage.name]);
  }
  const stages = [...blueprint.flow.stages].sort((a, b) => a.order - b.order);
  const workbenchLevel = blueprint.capability.skills.filter(skill => !usage.get(skill.id)?.length);

  const skillCard = (skill: SkillRef) => (
    <div className="bp" key={skill.id}>
      <div className="t"><span>{skill.name}</span><span className="tag">工作台级</span></div>
      <div className="s">{skill.id} · {SOURCE[skill.source] ?? skill.source}</div>
      <div className="kv" style={{ justifyContent: 'space-between', gap: 8 }}>
        <span>整个工作台可用</span>
        <span className="rule-actions"><button className="btn sm" onClick={() => setSkillDetail(skill.id)}>查看</button><button className="btn sm" disabled={save.isPending} onClick={() => save.mutate(blueprint.capability.skills.filter(item => item.id !== skill.id))}>移除</button></span>
      </div>
    </div>
  );

  const picker = (mode: 'workbench' | 'stage') => {
    const picked = mode === 'workbench' ? selected : stageSelected;
    const toggleItem = mode === 'workbench' ? toggle : toggleStage;
    const close = () => { if (mode === 'workbench') setOpen(false); else setStageId(null); };
    const submit = () => {
      if (mode === 'workbench') save.mutate(picked);
      else if (stageId) saveStage.mutate({ stageId, skills: picked });
    };
    return (
      <div className="modal-mask" onClick={close}>
        <div className="modal" onClick={event => event.stopPropagation()}>
          <div className="modal-hd">
            <div><h2>{mode === 'workbench' ? '添加工作台级技能' : '给步骤绑定技能'}</h2><p>{mode === 'workbench' ? '添加后整个工作台可用；需要限定到某一步，请用下方的步骤技能。' : '绑定后只在这个步骤生效；技能会自动加入工作台技能库。'}</p></div>
            <button className="close" onClick={close}>×</button>
          </div>
          <div className="publish-tools"><input className="member-search" autoFocus placeholder="搜索技能" value={search} onChange={event => setSearch(event.target.value)} /><span className="publish-count">已选 {picked.length}</span></div>
          {library.isError ? <div className="login-error" style={{ margin: '0 20px 10px' }}>{library.error instanceof Error ? library.error.message : '读取技能库失败'}</div> : null}
          <div className="publish-list">
            {library.isPending ? <div className="empty" style={{ padding: 24 }}>正在读取技能库…</div> : null}
            {rows.map(skill => (
              <label className={`publish-person${picked.some(item => item.id === skill.id) ? ' on' : ''}`} key={skill.id}>
                <input type="checkbox" checked={picked.some(item => item.id === skill.id)} onChange={() => toggleItem(skill)} />
                <span className="skill-pick-name"><b>{skill.name}</b><em>{skill.description || skill.id}</em></span>
                <span className="publish-role">{skill.source}{skill.installed ? ' · 已安装' : ''}</span>
              </label>
            ))}
            {!library.isPending && !rows.length ? <div className="empty" style={{ padding: 24 }}>没有匹配的技能。</div> : null}
          </div>
          {error ? <div className="login-error" style={{ margin: '0 20px' }}>{error}</div> : null}
          <div className="modal-ft"><span>已选 {picked.length} 个技能</span><div><button className="btn" onClick={close}>取消</button><button className="btn pri" disabled={save.isPending || saveStage.isPending} onClick={submit}>{save.isPending || saveStage.isPending ? '保存中…' : '保存'}</button></div></div>
        </div>
      </div>
    );
  };

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet">
            <h2>技能库</h2>
            <p>只显示「{blueprint.name}」已接入的技能；没有绑定步骤的是工作台级，绑定到步骤的是步骤级。</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="tag">工作台级 {blueprint.capability.skills.filter(skill => !usage.get(skill.id)?.length).length} · 步骤级 {blueprint.capability.skills.filter(skill => usage.get(skill.id)?.length).length}</span>
            <button className="btn pri sm" onClick={openPicker}>＋ 添加工作台级技能</button>
          </div>
        </div>


        <div className="skill-group">
          <h4>工作台级技能 <span>{workbenchLevel.length}</span></h4>
          <p className="step-tip">通用技能放这里，整个工作台的每个步骤都能用。</p>
          {workbenchLevel.length ? <div className="sk">{workbenchLevel.map(skillCard)}</div> : <div className="step-empty" style={{ padding: '4px 0 10px' }}>还没有工作台级技能。</div>}
        </div>
        <div className="step-skills">
          <h4>步骤级技能 <span className="step-count">{blueprint.capability.skills.filter(skill => usage.get(skill.id)?.length).length}</span></h4>
          <p className="step-tip">按步骤绑定，只在对应步骤生效；一个技能可以绑定多个步骤。添加时直接从 BA 全量技能库选择。</p>
          {stages.map(stage => (
            <div className="step-skill-row" key={stage.id}>
              <div className="step-skill-name"><b>{stage.name}</b><span>{stage.agent.actions.join('，')}</span></div>
              <div className="step-skill-chips">
                {(stage.skills ?? []).map(id => <button className="skill-chip skill-open" key={id} onClick={() => setSkillDetail(id)}>{blueprint.capability.skills.find(skill => skill.id === id)?.name ?? id}</button>)}
                {(stage.skills ?? []).length === 0 ? <span className="step-empty">还没有技能</span> : null}
                <button className="btn sm" onClick={() => openStage(stage.id)}>＋ 添加技能</button>
              </div>
            </div>
          ))}
        </div>
        {error && !open && !stageId ? <div className="login-error" style={{ marginTop: 12 }}>{error}</div> : null}

        {open ? picker('workbench') : null}
        {stageId ? picker('stage') : null}
        {skillDetail ? <SkillDetailModal id={skillDetail} onClose={() => setSkillDetail(null)} /> : null}
      </div>
    </div>
  );
}
