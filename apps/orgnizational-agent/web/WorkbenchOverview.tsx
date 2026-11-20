import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { MOD_FONT_SCALES, MOD_THEMES, WORKBENCH_MODS, modSurfaceStyle } from './mods';

import type { RuntimeItemView as RuntimeItem } from './mods';

function pendingLabel(pending: RuntimeItem['pending']) {
  if (pending.kind === 'self') return '轮到你';
  if (pending.kind === 'external') return `等 ${pending.actor}`;
  return '助手在办';
}

function AttentionWizard({ attention, pending, onAnswer }: {
  attention: NonNullable<RuntimeItem['attention']>;
  pending: boolean;
  onAnswer: (toolCallId: string, selections: Record<number, number[]>, custom: Record<number, string>) => void;
}) {
  const [index, setIndex] = useState(0);
  const [selections, setSelections] = useState<Record<number, number[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const questions = attention.questions;
  if (!questions.length) {
    return <div className="hand"><div className="why">助手需要你确认</div><div className="ask">{attention.question}</div><p className="rt-why">这个问题没有结构化选项，请刷新页面或到 BA 会话回答。</p></div>;
  }
  const current = questions[index]!;
  const picked = selections[index] ?? [];
  const isLast = index === questions.length - 1;
  const currentComplete = picked.length > 0 || Boolean(custom[index]?.trim());
  const allComplete = questions.every((_, questionIndex) => (selections[questionIndex] ?? []).length > 0 || Boolean(custom[questionIndex]?.trim()));
  const toggle = (optionIndex: number) => {
    setSelections(state => {
      const selected = state[index] ?? [];
      const next = current.multiSelect
        ? selected.includes(optionIndex) ? selected.filter(value => value !== optionIndex) : [...selected, optionIndex]
        : [optionIndex];
      return { ...state, [index]: next };
    });
  };
  return (
    <div className="hand attention-wizard">
      <div className="why">助手需要你确认 · 第 {index + 1} / {questions.length} 题</div>
      <div className="ask">{current.question}</div>
      <div className="attention-options">
        {current.options.map((option, optionIndex) => (
          <button type="button" key={optionIndex} className={picked.includes(optionIndex) ? 'picked' : ''} onClick={() => toggle(optionIndex)}>
            <b>{option.label}</b>
            {option.description ? <span>{option.description}</span> : null}
          </button>
        ))}
      </div>
      <input className="question-custom" value={custom[index] ?? ''} onChange={event => setCustom(state => ({ ...state, [index]: event.target.value }))} placeholder="补充说明（也可直接填答案）" />
      <div className="attention-nav">
        <button className="btn sm" disabled={index === 0} onClick={() => setIndex(value => Math.max(0, value - 1))}>上一题</button>
        {!isLast ? <button className="btn sm" disabled={!currentComplete} onClick={() => setIndex(value => Math.min(questions.length - 1, value + 1))}>下一题</button> : null}
        {isLast ? <button className="btn pri sm" disabled={!allComplete || pending || !attention.toolCallId} onClick={() => attention.toolCallId && onAnswer(attention.toolCallId, selections, custom)}>{pending ? '提交中…' : '提交回答'}</button> : null}
      </div>
    </div>
  );
}

interface ChatQuestionData { questions: { question: string; options: { label: string; description?: string }[]; multiSelect?: boolean }[] }

function ChatQuestionCard({ question, pending, onAnswer }: { question: { toolCallId: string; data: ChatQuestionData }; pending: boolean; onAnswer: (toolCallId: string, selections: Record<number, number[]>, custom: Record<number, string>) => void }) {
  const [selections, setSelections] = useState<Record<number, number[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const complete = question.data.questions.every((_, index) => (selections[index] ?? []).length > 0 || Boolean(custom[index]?.trim()));
  return (
    <div className="wb-chat-question">
      {question.data.questions.map((item, index) => (
        <div className="wb-chat-question-item" key={index}>
          <p>{item.question}</p>
          <div className="wb-chat-options">
            {item.options.map((option, optionIndex) => {
              const picked = (selections[index] ?? []).includes(optionIndex);
              return <button type="button" className={picked ? 'picked' : ''} key={optionIndex} onClick={() => setSelections(state => {
                const selected = state[index] ?? [];
                return { ...state, [index]: item.multiSelect ? (selected.includes(optionIndex) ? selected.filter(value => value !== optionIndex) : [...selected, optionIndex]) : [optionIndex] };
              })}><b>{option.label}</b>{option.description ? <span>{option.description}</span> : null}</button>;
            })}
          </div>
          <input value={custom[index] ?? ''} onChange={event => setCustom(state => ({ ...state, [index]: event.target.value }))} placeholder="补充说明（可选）" />
        </div>
      ))}
      <button className="wb-chat-answer" type="button" disabled={!complete || pending} onClick={() => onAnswer(question.toolCallId, selections, custom)}>{pending ? '提交中…' : '提交回答'}</button>
    </div>
  );
}

/** 每个用户自己的开关：这份工作台要不要交给自己的助手管理。 */
function PaManagementControl({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ['workbench', 'pa', id], queryFn: () => api.workbench.paManagement.query({ id }) });
  const [error, setError] = useState('');
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ['workbench', 'pa', id] }); };
  const enable = useMutation({
    mutationFn: () => api.workbench.enablePaManagement.mutate({ id }),
    onSuccess: () => { setError(''); refresh(); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '无法交给助手'),
  });
  const disable = useMutation({
    mutationFn: () => api.workbench.disablePaManagement.mutate({ id }),
    onSuccess: () => { setError(''); refresh(); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '解除失败'),
  });
  const enabled = state.data?.enabled ?? false;
  const busy = enable.isPending || disable.isPending;
  const displayError = error || state.data?.error || '';
  return (
    <div className="pa-manage">
      <label title="勾选后把这份工作台接入你自己的助手。取消勾选可解除接入">
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={event => { if (event.target.checked) enable.mutate(); else disable.mutate(); }}
        />
        由我的 PA 管理
      </label>
      {enabled ? <small>已交给你的助手</small> : null}
      {displayError ? <small className="pa-manage-error">{displayError}</small> : null}
    </div>
  );
}

export function WorkbenchOverview({ id, name, memberId, onBack }: { id: string; name: string; memberId: string; onBack: () => void }) {
  const queryClient = useQueryClient();
  const workbench = useQuery({ queryKey: ['workbench', 'mine', id], queryFn: () => api.workbench.getMine.query({ id }) });
  const runtime = useQuery({ queryKey: ['runtime', id], queryFn: () => api.runtime.list.query({ workbenchId: id }), refetchInterval: 2500 });
  const org = useQuery({ queryKey: ['org', 'members'], queryFn: () => api.org.members.query({}) });  const chat = useQuery({ queryKey: ['workbench-chat', id], queryFn: () => api.workbench.chat.history.query({ workbenchId: id }), refetchInterval: 2000, retry: false });
  const [chatInput, setChatInput] = useState('');
  const [chatOpen, setChatOpen] = useState(false);
  const sendChat = useMutation({
    mutationFn: (content: string) => api.workbench.chat.send.mutate({ workbenchId: id, content }),
    onSuccess: () => { setChatInput(''); setChatOpen(true); void queryClient.invalidateQueries({ queryKey: ['workbench-chat', id] }); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '助手消息发送失败'),
  });
  const answerChat = useMutation({
    mutationFn: (input: { toolCallId: string; selections: Record<number, number[]>; custom: Record<number, string> }) => api.workbench.chat.answer.mutate({ workbenchId: id, ...input }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['workbench-chat', id] }); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '回答提交失败'),
  });

  const [activeId, setActiveId] = useState<string | null>(null);
  const artifacts = useQuery({ queryKey: ['runtime', 'artifacts', id, activeId], queryFn: () => api.runtime.artifacts.query({ workbenchId: id, itemId: activeId! }), enabled: Boolean(activeId) });
  const [view, setView] = useState<'all' | 'self' | 'agent' | 'external' | 'completed'>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [fullDrawer, setFullDrawer] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [modId, setModId] = useState(() => localStorage.getItem(`oa-mod:${id}`) ?? 'board');
  const [modTheme, setModTheme] = useState(() => { const value = localStorage.getItem(`oa-theme:${id}`); return MOD_THEMES.some(theme => theme.id === value) ? value! : 'linear'; });
  const [modFont, setModFont] = useState(() => { const value = localStorage.getItem(`oa-font:${id}`); return MOD_FONT_SCALES.some(scale => scale.id === value) ? value! : 'base'; });
  const [artifactDetail, setArtifactDetail] = useState<{ name: string; mime: string; content: string } | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newAssigneeId, setNewAssigneeId] = useState(memberId);
  const [error, setError] = useState('');
  const model = workbench.data;
  const items = (runtime.data?.items ?? []) as RuntimeItem[];
  const active = items.find(item => item.id === activeId) ?? null;
  const activeItems = items.filter(item => item.status !== 'completed');
  const completedItems = items.filter(item => item.status === 'completed');
  const visibleItems = view === 'all' ? activeItems : view === 'completed' ? completedItems : activeItems.filter(item => item.pending.kind === view);
  const stages = model ? [...model.flow.stages].sort((a, b) => a.order - b.order) : [];
  const memberNames = Object.fromEntries((org.data?.people ?? []).map(person => [person.id, person.displayName]));
  const currentMod = WORKBENCH_MODS.find(mod => mod.id === modId) ?? WORKBENCH_MODS[0]!;
  const availableThemes = MOD_THEMES.filter(theme => (currentMod.themes ?? []).includes(theme.id));
  const fontIndex = Math.max(0, MOD_FONT_SCALES.findIndex(scale => scale.id === modFont));
  const changeFont = (delta: number) => { const next = MOD_FONT_SCALES[Math.max(0, Math.min(MOD_FONT_SCALES.length - 1, fontIndex + delta))]; if (!next) return; setModFont(next.id); localStorage.setItem(`oa-font:${id}`, next.id); };
  const CurrentMod = currentMod.component;
  const counts = {
    agent: activeItems.filter(item => item.pending.kind === 'agent').length,
    self: activeItems.filter(item => item.pending.kind === 'self').length,
    external: activeItems.filter(item => item.pending.kind === 'external').length,
  };
  const fullPage = Boolean(currentMod.fullPage) && view !== 'completed' && activeItems.length > 0;
  const pageInfo = model ? { userName: name, workbenchName: model.name, position: model.position, version: model.version, counts, total: activeItems.length, onCreate: () => { setCreateOpen(true); setActiveId(null); setError(''); }, onFlow: () => setFlowOpen(true) } : undefined;
  useEffect(() => {
    if (!availableThemes.length || availableThemes.some(theme => theme.id === modTheme)) return;
    const next = availableThemes[0]?.id;
    if (next) { setModTheme(next); localStorage.setItem(`oa-theme:${id}`, next); }
  }, [availableThemes, modTheme, id]);
  const chooseMod = (nextId: string, requestedTheme?: string) => {
    const next = WORKBENCH_MODS.find(mod => mod.id === nextId) ?? WORKBENCH_MODS[0]!;
    const nextTheme = requestedTheme && next.themes.includes(requestedTheme) ? requestedTheme : next.themes.includes(modTheme) ? modTheme : (next.themes[0] ?? modTheme);
    setModId(next.id); setModTheme(nextTheme);
    localStorage.setItem(`oa-mod:${id}`, next.id);
    localStorage.setItem(`oa-theme:${id}`, nextTheme);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };
  useEffect(() => {
    const action = chat.data?.action;
    if (!action || action.type !== 'set_view') return;
    chooseMod(action.viewId);
    queryClient.setQueryData(['workbench-chat', id], (previous: typeof chat.data) => previous ? { ...previous, action: null } : previous);
  }, [chat.data?.action, id, queryClient]);
  const picker = (
    <div className="mod-picker">
      <button type="button" className="mod-picker-trigger" aria-haspopup="menu" title={`视图：${currentMod.name}${availableThemes.length ? ` · ${MOD_THEMES.find(theme => theme.id === modTheme)?.name ?? ''}` : ''}`}>
        <span className="mod-picker-icon">▦</span>
      </button>
      <div className="mod-picker-pop" role="menu">
        <div className="mod-picker-section">
          <span className="mod-picker-label">视图 <em>主题在右侧切换</em></span>
          <div className="mod-choice-list">
            {WORKBENCH_MODS.map(mod => (
              <div className={`mod-choice${mod.id === modId ? ' on' : ''}`} key={mod.id} role="button" tabIndex={0} onClick={() => chooseMod(mod.id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseMod(mod.id); } }}>
                <div className="mod-choice-heading">
                  <b>{mod.name}</b>
                  <div className="mod-choice-themes" aria-label={`${mod.name}主题`} onClick={event => event.stopPropagation()}>
                    {mod.themes.length ? mod.themes.map(themeId => {
                      const theme = MOD_THEMES.find(item => item.id === themeId);
                      if (!theme) return null;
                      return <button type="button" key={themeId} className={mod.id === modId && modTheme === themeId ? 'on' : ''} title={`${theme.name}：${theme.description}`} aria-label={`${mod.name} ${theme.name}`} style={{ background: `linear-gradient(135deg, ${theme.colors.primary}, ${theme.colors.accent})`, borderColor: theme.colors.surface }} onClick={() => chooseMod(mod.id, themeId)} />;
                    }) : <span className="mod-choice-fixed">固定</span>}
                  </div>
                </div>
                <small>{mod.description}</small>
              </div>
            ))}
          </div>
        </div>
        <div className="mod-picker-section">
          <span className="mod-picker-label">整体字号 <em>第 {fontIndex + 1} / {MOD_FONT_SCALES.length} 级</em></span>
          <div className="mod-font-stepper">
            <button type="button" aria-label="减小字号" disabled={fontIndex === 0} onClick={() => changeFont(-1)}>−</button>
            <div><b>{MOD_FONT_SCALES[fontIndex]?.name}</b><span>{MOD_FONT_SCALES[fontIndex]?.base}</span></div>
            <button type="button" aria-label="增大字号" disabled={fontIndex === MOD_FONT_SCALES.length - 1} onClick={() => changeFont(1)}>＋</button>
          </div>
        </div>
      </div>
    </div>
  );
  const activeRule = active?.pending.ruleId && model ? model.capability.rules.find(rule => rule.id === active.pending.ruleId) : undefined;

  const createItem = useMutation({
    mutationFn: () => api.runtime.create.mutate({ workbenchId: id, title: newTitle.trim(), content: newContent.trim(), assigneeId: newAssigneeId }),
    onSuccess: () => {
      setCreateOpen(false);
      setNewTitle('');
      setNewContent('');
      setNewAssigneeId(memberId);
      setView('all');
      setActiveId(null);
      setError('');
      void queryClient.invalidateQueries({ queryKey: ['runtime', id] });
    },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '新建事项失败'),
  });
  const answerAttention = useMutation({
    mutationFn: (input: { toolCallId: string; selections: Record<number, number[]>; custom: Record<number, string> }) => api.runtime.answerAttention.mutate({ workbenchId: id, itemId: activeId!, ...input }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['runtime', id] }); setError(''); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '回答提交失败'),
  });
  const approve = useMutation({
    mutationFn: (itemId: string) => api.runtime.approve.mutate({ workbenchId: id, itemId }),
    onSuccess: () => { setActiveId(null); void queryClient.invalidateQueries({ queryKey: ['runtime', id] }); setError(''); },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '确认失败'),
  });

  const stageById = new Map(stages.map(stage => [stage.id, stage]));
  const activeStage = active ? stageById.get(active.stageId) : undefined;
  const externalPoint = active?.pending.kind === 'external' && model
    ? (model.flow.confirmations ?? []).find(point => point.stageId === active.stageId && point.kind === 'external')
    : undefined;
  const confirmationPage = useQuery({ queryKey: ['runtime', 'confirmation-page', id, externalPoint?.id, activeId], queryFn: () => api.runtime.confirmationWebhook.query({ workbenchId: id, pointId: externalPoint!.id, itemId: activeId! }), enabled: Boolean(externalPoint && activeId) });
  const downloadArtifact = (artifact: { name: string; mime: string; content: string }) => {
    const url = URL.createObjectURL(new Blob([artifact.content], { type: artifact.mime || 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = artifact.name;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="scr on runtime-scr">
      <aside className="rail">
        <div>
          <div className="rnav">
            <div onClick={onBack}>← 我的工作台</div>
            <div className={view === 'self' ? 'on' : ''} onClick={() => setView('self')}>轮到我 <span className="cnt you num">{counts.self}</span></div>
            <div className={view === 'agent' ? 'on' : ''} onClick={() => setView('agent')}>助手在办 <span className="cnt agent num">{counts.agent}</span></div>
            <div className={view === 'external' ? 'on' : ''} onClick={() => setView('external')}>等对方 <span className="cnt num">{counts.external}</span></div>
            <div className={view === 'all' ? 'on' : ''} onClick={() => setView('all')}>流程看板</div>
            <div className={view === 'completed' ? 'on' : ''} onClick={() => setView('completed')}>已完成 <span className="cnt num">{completedItems.length}</span></div>
          </div>
        </div>
        <div>
          <h4>接入的系统</h4>
          <div className="mini">
            {(model?.capability.connectors ?? []).length ? model!.capability.connectors.map(connector => <div key={connector.id}><span>{connector.name}</span><span className="st ok">已接入</span></div>) : <div><span>暂无系统连接</span></div>}
          </div>
        </div>
        <div className="foot">{model ? `由工坊发布：${model.name} · v${model.version}` : '正在确认权限…'}</div>
      </aside>

      <main className="dmain runtime-main" style={model ? modSurfaceStyle(availableThemes.length ? modTheme : 'linear', modFont) : undefined}>
      {model ? (
        <div className="runtime-page-actions">
          <PaManagementControl id={id} />
          {picker}
          <button className="rt-add" type="button" aria-label="手工新建任务" title="手工新建任务" onClick={() => { setCreateOpen(true); setActiveId(null); setError(''); }}>＋</button>
          <button className="rt-flow" type="button" aria-label="查看流程步骤" title="查看流程步骤" onClick={() => setFlowOpen(true)}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="6" rx="1" /><rect x="14" y="15" width="7" height="6" rx="1" /><path d="M6.5 9v3.5A2.5 2.5 0 0 0 9 15h5" /><path d="m12 12 2 3-2 3" /></svg></button>
        </div>
      ) : null}
      {!fullPage ? (
        <>
      <div className="rt-page-head">
        <div className="rt-greet"><h2>早上好，{name}</h2><p>当前 {activeItems.length} 件事项在流程里，按阶段分组；点开卡片看卡在谁那里。</p></div>
      </div>
      <div className="sum rt-sum">
        <div><div className="k">助手在办</div><div className="v agent num">{counts.agent}</div></div>
        <div><div className="k">轮到你</div><div className="v you num">{counts.self}</div></div>
        <div><div className="k">等对方</div><div className="v num">{counts.external}</div></div>
        <div className="note">每个事项当前只卡在一个确认点；自己确认后进入下一步。</div>
      </div>
        </>
      ) : null}

      {workbench.isError ? <div className="login-error">{workbench.error instanceof Error ? workbench.error.message : '无法打开这份工作台'}</div> : null}
      {runtime.isError ? <div className="login-error">{runtime.error instanceof Error ? runtime.error.message : '无法读取事项'}</div> : null}
      {error ? <div className="login-error">{error}</div> : null}

      {model ? (
        view === 'completed' ? (
          <div className="rt-board">
            <div className="rt-board-hd rt-board-title">
              <div>
                <span className="eyebrow">{model.position}</span>
                <div className="rt-title-row"><h2>{model.name}</h2></div>
                <p>已完成事项 · {completedItems.length} 件</p>
              </div>
            </div>
            <div className="rt-board-sub"><h3>已完成</h3><span>这些事项已经结束，不再参与流程推进</span></div>
            {completedItems.length ? (
              <div className="rt-completed-list">
                {completedItems.map(item => (
                  <button className="card rt-card" key={item.id} onClick={() => setActiveId(item.id)}>
                    <div className="t">{item.title}</div>
                    <div className="s">{item.source} · 完成于 {item.completedAt ? new Date(item.completedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</div>
                    <div className="rt-card-ft"><span className="rt-pill agent">已完成</span><span>{item.stageName}</span></div>
                  </button>
                ))}
              </div>
            ) : <div className="rt-col-empty" style={{ padding: 30 }}>还没有已完成的事项。</div>}
          </div>
        ) : activeItems.length ? (
          fullPage ? <CurrentMod items={visibleItems} stages={stages} theme={modTheme} fontScale={modFont} memberNames={memberNames} onOpen={setActiveId} page={pageInfo} /> : (
          <div className="rt-board">
            <div className="rt-board-hd rt-board-title">
              <div>
                <span className="eyebrow">{model.position}</span>
                <div className="rt-title-row"><h2>{model.name}</h2></div>
                <p>{`v${model.version} · ${model.assignees?.length ?? 0} 人 · 按流程运行`}</p>
              </div>
            </div>
            <div className="rt-board-sub"><h3>{currentMod.name}</h3><span>{view === 'all' ? currentMod.description : `当前筛选：${view === 'self' ? '轮到我' : view === 'external' ? '等对方' : '助手在办'}`}</span></div>
            <CurrentMod items={visibleItems} stages={stages} theme={modTheme} fontScale={modFont} memberNames={memberNames} onOpen={setActiveId} />
          </div>
          )
        ) : runtime.isPending ? <div className="empty" style={{ padding: 30 }}>正在读取运行事项…</div> : (
          <div className="rt-board">
            <div className="rt-board-hd rt-board-title">
              <div>
                <span className="eyebrow">{model.position}</span>
                <div className="rt-title-row"><h2>{model.name}</h2></div>
                <p>{`v${model.version} · ${model.assignees?.length ?? 0} 人 · 按流程运行`}</p>
              </div>
            </div>
            <div className="rt-board-sub"><h3>流程看板</h3><span>按当前阶段分组</span></div>
            <div className="cols rt-cols" style={{ gridTemplateColumns: `repeat(${Math.max(1, stages.length)}, minmax(190px, 1fr))` }}>
              {stages.map(stage => (
                <div className="col" key={stage.id}>
                  <div className="chd"><span>{stage.name}</span><span className="num">0</span></div>
                  <div className="rt-col-empty">暂无事项</div>
                </div>
              ))}
            </div>
          </div>
        )
      ) : null}

      {flowOpen && model ? (
        <div className="modal-mask" onClick={() => setFlowOpen(false)}>
          <div className="modal workflow-modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd"><div><h2>流程步骤</h2><p>{model.name} · v{model.version}</p></div><button className="close" onClick={() => setFlowOpen(false)}>×</button></div>
            <div className="workflow-body">
              <div className="wf-stages">
                {stages.map(stage => {
                  const rule = stage.human ? model.capability.rules.find(item => item.id === stage.human!.gate) : undefined;
                  const party = stage.counterparty ? model.flow.chains.find(chain => chain.id === stage.counterparty!.chainId)?.nodes.find(node => node.id === stage.counterparty!.nodeId) : undefined;
                  const confirmations = (model.flow.confirmations ?? []).filter(point => point.stageId === stage.id);
                  return (
                    <div className={`wf-stage${party ? ' external' : ''}`} key={stage.id}>
                      <b>{stage.name}{party ? <span className="wf-ext">外部</span> : null}</b>
                      <span className="wf-agent-label">助手办</span>
                      <p>{stage.agent.actions.join('，')}</p>
                      <div className={`wf-stage-skills${stage.skills?.length ? '' : ' empty'}`}>技能：{stage.skills?.length ? stage.skills.map(id => model.capability.skills.find(skill => skill.id === id)?.name ?? id).join(' · ') : '未绑定'}</div>
                      {confirmations.length ? (
                        <div className={`wf-confirm${party ? ' external' : ''}`}>
                          <span className="wf-confirm-label">确认卡点</span>
                          {confirmations.map(point => (
                            <div className="wf-confirm-row" key={point.id}>
                              <b>{point.kind === 'self' ? `自己确认 · ${rule?.label ?? '内部确认'}` : `等 ${point.actor} ${point.need === 'approved' ? '确认' : '回复'}`}</b>
                            </div>
                          ))}
                        </div>
                      ) : <div className={`wf-confirm${party ? ' external' : ''}`}><span className="wf-confirm-none">无确认卡点</span></div>}
                    </div>
                  );
                })}
              </div>
              <div className="wf-chain">
                <span className="wf-chain-label">决策链</span>
                {(model.flow.confirmations ?? []).map(point => {
                  const stage = model.flow.stages.find(item => item.id === point.stageId);
                  return (
                    <div className={`wf-chain-card${point.kind === 'self' ? ' self' : ''}`} key={point.id}>
                      <b>{point.kind === 'self' ? '我（工作台用户）' : point.actor}</b>
                      <span>{point.kind === 'self' ? '自己确认' : point.role}</span>
                      <em>{point.kind === 'self' ? stage?.name ?? '本步骤' : `${point.need === 'approved' ? '确认' : '回复'} · ${stage?.name ?? '本步骤'}`}</em>
                      <span className="wf-chain-desc">{point.description}</span>
                    </div>
                  );
                })}
                {!(model.flow.confirmations ?? []).length ? <span className="wf-chain-empty">还没有确认点</span> : null}
              </div>
            </div>
            <div className="modal-ft"><span>只读流程视图</span><div><button className="btn" onClick={() => setFlowOpen(false)}>关闭</button></div></div>
          </div>
        </div>
      ) : null}

      {createOpen ? (
        <aside className="drawer on runtime-drawer" aria-label="新建事项">
          <button className="close" onClick={() => setCreateOpen(false)} aria-label="关闭">×</button>
          <span className="rt-pill agent">手工新建</span>
          <h2>新建事项</h2>
          <div className="sub">添加后会通过任务源进入流程，并出现在第一列。</div>
          <div className="cfg-form" style={{ padding: '4px 0' }}>
            <label>任务标题<input className="rt-form-input" autoFocus value={newTitle} onChange={event => setNewTitle(event.target.value)} placeholder="例如：苏州启明 10 月报账单" /></label>
            <label>负责人<select value={newAssigneeId} onChange={event => setNewAssigneeId(event.target.value)}>{(model?.assignees ?? []).map(assignee => <option key={assignee.memberId} value={assignee.memberId}>{memberNames[assignee.memberId] ?? assignee.memberId}</option>)}</select></label>
            <label>内容<textarea className="rt-form-textarea" value={newContent} onChange={event => setNewContent(event.target.value)} placeholder="补充这次任务的内容、来源或备注" /></label>
            {error ? <div className="login-error">{error}</div> : null}
          </div>
          <div className="rt-create-actions">
            <button className="btn" onClick={() => setCreateOpen(false)}>取消</button>
            <button className="btn pri" disabled={!newTitle.trim() || createItem.isPending} onClick={() => createItem.mutate()}>{createItem.isPending ? '添加中…' : '添加'}</button>
          </div>
        </aside>
      ) : null}

      {active ? (
        <aside className={`drawer on runtime-drawer${fullDrawer ? ' full' : ''}`} aria-label="事项详情">
          <button className="close" onClick={() => { setActiveId(null); setFullDrawer(false); }} aria-label="关闭">×</button>
          <span className={`rt-pill ${active.pending.kind}`}>{pendingLabel(active.pending)}</span>
          <div className="runtime-title-row">
            <h2>{active.title}</h2>
            {active.sessionUrl ? (
              <a className="drawer-title-action" href={active.sessionUrl} target="_blank" rel="noreferrer" aria-label="打开 BA 会话" title="打开 BA 会话">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>
              </a>
            ) : (
              <button className="drawer-title-action" onClick={() => setFullDrawer(value => !value)} aria-label={fullDrawer ? '退出全屏' : '全屏打开'} title={fullDrawer ? '退出全屏' : '全屏打开'}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3" /><path d="M16 3h3a2 2 0 0 1 2 2v3" /><path d="M8 21H5a2 2 0 0 1-2-2v-3" /><path d="M16 21h3a2 2 0 0 0 2-2v-3" /></svg>
              </button>
            )}
          </div>
          <div className="sub">{active.source} · {active.stageName}</div>
          {active.content ? <div className="rt-content">{active.content}</div> : null}


          {active.attention ? (
            <AttentionWizard
              key={`${active.attention.id}-${active.attention.toolCallId ?? ''}`}
              attention={active.attention}
              pending={answerAttention.isPending}
              onAnswer={(toolCallId, selections, custom) => answerAttention.mutate({ toolCallId, selections, custom })}
            />
          ) : active.status === 'completed' ? (
            <div className="hand external"><div className="why">已完成</div><div className="ask">这个事项已经结束</div><p className="rt-why">完成于 {active.completedAt ? new Date(active.completedAt).toLocaleString('zh-CN') : '—'}，不再参与流程推进。</p></div>
          ) : active.pending.kind === 'self' ? (
            <div className="hand">
              <div className="why">{active.isLastStage ? '要你确认 · 确认后本单完成' : '要你确认 · 这一步通过后继续推进'}</div>
              <div className="ask">{activeRule?.ask ?? (active.isLastStage ? '确认当前步骤的结果，本单完成。' : '确认当前步骤的结果，继续下一步。')}</div>
              {activeRule?.why ? <p className="rt-why">{activeRule.why}</p> : null}
              <button className="btn pri" disabled={approve.isPending} onClick={() => approve.mutate(active.id)}>{approve.isPending ? '确认中…' : active.isLastStage ? '确认并完成' : '确认并继续'}</button>
            </div>
          ) : active.pending.kind === 'external' ? (
            <div className="hand external rt-hand">
              {externalPoint ? <a className="rt-share" href={confirmationPage.data?.pageUrl ?? '#'} target="_blank" rel="noreferrer" aria-label="打开外部确认页" title="打开外部确认页" onClick={event => { if (!confirmationPage.data?.pageUrl) event.preventDefault(); }}>
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" /><path d="m8.6 10.7 6.8-3.4" /><path d="m8.6 13.3 6.8 3.4" /></svg>
              </a> : null}
              <div className="why">等对方确认 · 当前卡点</div>
              <div className="ask">{active.pending.actor}{active.pending.need === 'approved' ? '确认后' : '回复后'}继续</div>
              <p className="rt-why">{active.pending.role ? `${active.pending.role}；` : ''}这一步不轮到你操作，对方确认后事项会自动进入下一步。</p>
            </div>
          ) : (
            <div className="hand agent">
              <div className="why">助手在办</div>
              <div className="ask">当前阶段由助手推进</div>
              <p className="rt-why">{activeStage?.agent.doneWhen ?? '完成后进入下一步。'}</p>
            </div>
          )}

          <section className="sec">
            <h4>产物</h4>
            {artifacts.data?.length ? (
              <div className="rt-artifacts">
                {artifacts.data.map(artifact => (
                  <div className="rt-artifact" key={artifact.id}>
                    <div><b>{artifact.name}</b><span>{artifact.mime}</span></div>
                    <div className="rt-artifact-actions">
                      <button className="btn sm" onClick={() => setArtifactDetail(artifact)}>预览</button>
                      <button className="btn sm" onClick={() => downloadArtifact(artifact)}>下载</button>
                    </div>
                  </div>
                ))}
              </div>
            ) : <p className="rt-why">这个事项还没有产物。</p>}
          </section>

          <section className="sec">
            <h4>接力记录</h4>
            <div className="rt-timeline">
              {active.events.map(event => <div key={event.id}><i /><span>{event.text}</span><em>{new Date(event.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</em></div>)}
            </div>
          </section>
        </aside>
      ) : null}

      {artifactDetail ? (
        <div className="modal-mask" onClick={() => setArtifactDetail(null)}>
          <div className="modal artifact-modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd"><div><h2>{artifactDetail.name}</h2><p>{artifactDetail.mime}</p></div><button className="close" onClick={() => setArtifactDetail(null)}>×</button></div>
            <pre className="artifact-preview">{artifactDetail.content}</pre>
            <div className="modal-ft"><span>只读预览</span><div><button className="btn" onClick={() => downloadArtifact(artifactDetail)}>下载</button><button className="btn pri" onClick={() => setArtifactDetail(null)}>关闭</button></div></div>
          </div>
        </div>
      ) : null}

      <div className={`wb-chat-dock${chatOpen ? ' open' : ''}`}>
        {chatOpen ? (
          <div className="wb-chat-panel">
            <div className="wb-chat-head"><b>工作台助手</b><button type="button" onClick={() => setChatOpen(false)} aria-label="收起">×</button></div>
            <div className="wb-chat-messages">
              {chat.data?.messages.length ? chat.data.messages.slice(-8).map((message, index) => <div className={`wb-chat-message ${message.role}`} key={index}>{message.role === 'assistant' ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown> : message.content}</div>) : <div className="wb-chat-empty">可以直接问：本周有哪些任务卡住？帮我把今天到期的任务列出来。也可以说“切到协同矩阵”。</div>}
              {sendChat.isPending ? <div className="wb-chat-message assistant pending">助手正在处理…</div> : null}
              {chat.data?.question ? <ChatQuestionCard key={chat.data.question.toolCallId} question={{ toolCallId: chat.data.question.toolCallId, data: chat.data.question.data as ChatQuestionData }} pending={answerChat.isPending} onAnswer={(toolCallId, selections, custom) => answerChat.mutate({ toolCallId, selections, custom })} /> : null}
            </div>
          </div>
        ) : null}
        <form className="wb-composer" onSubmit={event => { event.preventDefault(); const content = chatInput.trim(); if (content && !sendChat.isPending) sendChat.mutate(content); }}>
          <span className="wb-composer-icon">✦</span>
          <input value={chatInput} onChange={event => setChatInput(event.target.value)} onFocus={() => setChatOpen(true)} placeholder="交给助手一件事，或问问工作台…" aria-label="工作台助手输入" />
          <button type="submit" disabled={!chatInput.trim() || sendChat.isPending}>{sendChat.isPending ? '处理中…' : '交给助手'}</button>
        </form>
      </div>
      </main>
    </div>
  );
}
