import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { validateBlueprint } from '../shared/blueprint';
import { PublishDialog } from './PublishDialog';
import { SkillDetailModal } from './SkillDetail';
import { KnowledgeDetailModal } from './KnowledgeDetail';
import { StartWebhookDialog } from './StartWebhookDialog';
import { ConfirmationWebhookDialog } from './ConfirmationWebhookDialog';
import { api } from './api';

interface ToolInfo { name: string; status?: string }
interface QuestionOption { label: string; description?: string }
interface QuestionItem { question: string; options: QuestionOption[]; multiSelect?: boolean }
interface QuestionState {
  toolCallId: string;
  status: 'waiting' | 'answered' | 'closed';
  answer: unknown;
  data: { questions: QuestionItem[] };
}
interface BuilderMessage {
  id: number;
  role: string;
  content: string;
  data: { tools?: ToolInfo[]; question?: QuestionState } | null;
}
interface Turn { role: 'user' | 'assistant'; messages: BuilderMessage[] }
interface ResearchPart { status: 'ready' | 'error'; total: number; items: { id: string; name: string; meta?: string }[]; error?: string }
interface BuilderResearch { updatedAt: string; skills: ResearchPart; connectors: ResearchPart; knowledge: ResearchPart }

function groupTurns(messages: BuilderMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message.role === 'user') { turns.push({ role: 'user', messages: [message] }); continue; }
    const last = turns.at(-1);
    if (last?.role === 'assistant') last.messages.push(message);
    else turns.push({ role: 'assistant', messages: [message] });
  }
  return turns;
}

function toolSummary(tools: ToolInfo[]) {
  const counts = new Map<string, { count: number; error: boolean }>();
  for (const tool of tools) {
    if (tool.name.split('__').pop() === 'AskUserQuestion') continue;
    const name = tool.name.replace(/^mcp_[^_]+__/, '');
    const current = counts.get(name) ?? { count: 0, error: false };
    current.count += 1;
    current.error ||= tool.status === 'error';
    counts.set(name, current);
  }
  return [...counts.entries()].map(([name, value]) => ({ name, ...value }));
}

function QuestionCard({ question, pending, onAnswer }: {
  question: QuestionState;
  pending: boolean;
  onAnswer: (answer: { selections: Record<number, number[]>; custom: Record<number, string> }) => void;
}) {
  const [picked, setPicked] = useState<Record<number, number[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const waiting = question.status === 'waiting';
  const answered = question.status === 'answered';

  const toggle = (questionIndex: number, optionIndex: number, multi: boolean) => {
    setPicked(current => {
      const selected = current[questionIndex] ?? [];
      const next = multi
        ? selected.includes(optionIndex) ? selected.filter(value => value !== optionIndex) : [...selected, optionIndex]
        : [optionIndex];
      return { ...current, [questionIndex]: next };
    });
  };

  const complete = question.data.questions.every((item, index) => {
    const selected = picked[index] ?? [];
    if (!selected.length) return false;
    return !selected.includes(item.options.length) || Boolean(custom[index]?.trim());
  });

  return (
    <div className={`question-card${waiting ? ' waiting' : ''}`}>
      <div className="question-hd">{answered ? '已回答' : waiting ? '需要你确认' : '问题已结束'}</div>
      {question.data.questions.map((item, questionIndex) => (
        <div className="question-item" key={questionIndex}>
          <p>{item.question}</p>
          <div className="question-options">
            {item.options.map((option, optionIndex) => (
              <button
                type="button"
                key={optionIndex}
                disabled={!waiting}
                className={(picked[questionIndex] ?? []).includes(optionIndex) ? 'picked' : ''}
                onClick={() => toggle(questionIndex, optionIndex, Boolean(item.multiSelect))}
              >
                <b>{option.label}</b>
                {option.description ? <span>{option.description}</span> : null}
              </button>
            ))}
            <button
              type="button"
              disabled={!waiting}
              className={`${(picked[questionIndex] ?? []).includes(item.options.length) ? 'picked' : ''} question-other`}
              onClick={() => toggle(questionIndex, item.options.length, Boolean(item.multiSelect))}
            >
              <b>其他</b>
              <span>自己填写</span>
            </button>
          </div>
          {(picked[questionIndex] ?? []).includes(item.options.length) && waiting ? (
            <input
              className="question-custom"
              autoFocus
              placeholder="输入你的答案"
              value={custom[questionIndex] ?? ''}
              onChange={event => setCustom(current => ({ ...current, [questionIndex]: event.target.value }))}
            />
          ) : null}
        </div>
      ))}
      {waiting ? (
        <button
          className="btn pri sm"
          style={{ marginTop: 8 }}
          disabled={!complete || pending}
          onClick={() => {
            const customAnswers: Record<number, string> = {};
            question.data.questions.forEach((item, index) => {
              if ((picked[index] ?? []).includes(item.options.length) && custom[index]?.trim()) customAnswers[index] = custom[index]!.trim();
            });
            onAnswer({ selections: picked, custom: customAnswers });
          }}
        >
          {pending ? '提交中…' : '提交回答'}
        </button>
      ) : null}
    </div>
  );
}

function ResearchPanel({ workbenchId }: { workbenchId: string }) {
  const research = useQuery({
    queryKey: ['builder', 'research', workbenchId],
    queryFn: () => api.builder.research.query({ workbenchId }),
    refetchInterval: 1800,
  });
  const data = research.data as BuilderResearch | null | undefined;
  const parts: [string, ResearchPart | undefined][] = [
    ['技能', data?.skills],
    ['连接器', data?.connectors],
    ['知识库', data?.knowledge],
  ];
  return (
    <div className="research-panel">
      <div className="research-hd"><b>研究资源</b><span>{data ? `更新于 ${new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '等待助手研究…'}</span></div>
      <div className="research-grid">
        {parts.map(([label, part]) => (
          <div className={`research-card${part?.status === 'error' ? ' error' : ''}`} key={label}>
            <div className="research-title"><b>{label}</b><span>{part?.status === 'ready' ? `${part.total} 个` : part?.status === 'error' ? '读取失败' : '待研究'}</span></div>
            {part?.status === 'ready' ? (
              <div className="research-chips">{part.items.slice(0, 5).map(item => <span key={item.id} title={item.id}>{item.name}</span>)}{part.total > 5 ? <em>+{part.total - 5}</em> : null}</div>
            ) : <p className="research-empty">{part?.error ?? '助手会先研究 BA 里的真实资源，再生成工作台。'}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Builder({ workbenchId, onBack, onPublished, canPublish }: {
  workbenchId: string;
  onBack: () => void;
  onPublished: () => void;
  canPublish: boolean;
}) {
  const queryClient = useQueryClient();
  const [started, setStarted] = useState(false);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const scroller = useRef<HTMLDivElement | null>(null);
  const initialPrompt = useRef<string | null>(null);

  const start = useMutation({ mutationFn: () => api.builder.start.mutate({ workbenchId }) });
  const messages = useQuery({
    queryKey: ['builder', workbenchId],
    queryFn: () => api.builder.messages.query({ workbenchId }),
    refetchInterval: 1200,
    enabled: started,
  });
  const blueprint = useQuery({
    queryKey: ['blueprint', workbenchId],
    queryFn: () => api.blueprint.get.query({ id: workbenchId }),
    refetchInterval: 1500,
  });
  const send = useMutation({
    mutationFn: (content: string) => api.builder.send.mutate({ workbenchId, content }),
    onSuccess: () => {
      setError('');
      void queryClient.invalidateQueries({ queryKey: ['builder', workbenchId] });
      void queryClient.invalidateQueries({ queryKey: ['blueprint', workbenchId] });
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '发送失败'),
  });
  const answer = useMutation({
    mutationFn: (input: { toolCallId: string; selections: Record<number, number[]>; custom: Record<number, string> }) =>
      api.builder.answer.mutate({ workbenchId, toolCallId: input.toolCallId, answer: input }),
    onSuccess: () => {
      setError('');
      void queryClient.invalidateQueries({ queryKey: ['builder', workbenchId] });
      void queryClient.invalidateQueries({ queryKey: ['blueprint', workbenchId] });
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '回答没有提交成功'),
  });
  const [publishOpen, setPublishOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInput = useRef<HTMLInputElement | null>(null);
  const [skillDetail, setSkillDetail] = useState<string | null>(null);
  const [knowledgeDetail, setKnowledgeDetail] = useState<{ id: string; name: string } | null>(null);
  const [startHookOpen, setStartHookOpen] = useState(false);
  const [confirmationHook, setConfirmationHook] = useState<{ id: string; label: string } | null>(null);

  useEffect(() => {
    setStarted(false);
    setError('');
    setNotice('');
    initialPrompt.current = sessionStorage.getItem(`oa-builder-prompt:${workbenchId}`);
    if (initialPrompt.current) sessionStorage.removeItem(`oa-builder-prompt:${workbenchId}`);
    start.mutate(undefined, {
      onSuccess: () => setStarted(true),
      onError: reason => setError(reason instanceof Error ? reason.message : '无法开始会话'),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workbenchId]);

  useEffect(() => {
    if (!started || !initialPrompt.current) return;
    const prompt = initialPrompt.current;
    initialPrompt.current = null;
    send.mutate(prompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started]);

  const list = (messages.data?.messages ?? []) as BuilderMessage[];
  const turns = groupTurns(list);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [turns.length, messages.data?.running]);

  const model = blueprint.data;
  const workbenchSkills = model ? model.capability.skills.filter(skill => !model.flow.stages.some(stage => stage.skills?.includes(skill.id))) : [];

  useEffect(() => {
    if (model?.name) setTitleDraft(model.name);
  }, [model?.name]);

  const rename = useMutation({
    mutationFn: (title: string) => api.workbench.rename.mutate({ id: workbenchId, title }),
    onSuccess: () => {
      setNotice('标题已更新');
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      void queryClient.invalidateQueries({ queryKey: ['blueprint', workbenchId] });
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '标题修改失败'),
  });
  const setVisibility = useMutation({
    mutationFn: (visibility: 'private' | 'team' | 'organization') => api.workbench.setVisibility.mutate({ id: workbenchId, visibility }),
    onSuccess: (_result, visibility) => {
      setNotice(visibility === 'private' ? '已设为仅自己可见' : visibility === 'team' ? '已设为团队可见' : '已设为组织可见');
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      void queryClient.invalidateQueries({ queryKey: ['blueprint', workbenchId] });
      void queryClient.invalidateQueries({ queryKey: ['builder', workbenchId] });
    },
    onError: reason => setError(reason instanceof Error ? reason.message : '可见性更新失败'),
  });

  useEffect(() => {
    if (model?.status === 'published') void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
  }, [model?.status, queryClient]);

  const problems = model ? validateBlueprint(model) : [];
  const submitting = send.isPending || messages.data?.running;

  const submit = () => {
    const text = input.trim();
    if (!text || submitting) return;
    setInput('');
    send.mutate(text);
  };

  return (
    <div className="spane on" id="st-builder">
      <div className="chat">
        <div className="chat-hd">
          <div>
            <b>对话搭建</b>
            <span>{model ? `${model.name} · ${model.visibility === 'private' ? '仅自己可见' : model.status === 'draft' ? '草稿' : `v${model.version}`}` : '正在连接助手…'}</span>
          </div>
          <button className="btn sm" onClick={onBack}>返回列表</button>
        </div>
        <div className="msgs" ref={scroller}>
          {start.isPending ? <div className="m ai">正在为这份工作台建立会话…</div> : null}
          {turns.length === 0 && !start.isPending ? (
            <div className="m ai">
              我是搭建助手。用一段话描述这个岗位要处理的事、每一步谁来做、卡在对方哪里，我会把它写成阶段、规则和决策链；改完你确认再发布。
            </div>
          ) : null}
          {turns.map((turn, index) => {
            if (turn.role === 'user') {
              return <div className="m me" key={`u-${index}`}>{turn.messages.map(message => message.content).filter(Boolean).join('\n')}</div>;
            }
            const text = turn.messages.map(message => message.content).filter(Boolean).join('\n\n');
            const tools = toolSummary(turn.messages.flatMap(message => message.data?.tools ?? []));
            const questions = turn.messages.flatMap(message => message.data?.question ? [message.data.question] : []);
            return (
              <div className="m ai" key={`a-${index}`}>
                <div className="msg-role">助手</div>
                {text ? <div className="md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown></div> : null}
                {tools.length ? (
                  <details className="tool-group">
                    <summary>工具调用 {tools.reduce((sum, item) => sum + item.count, 0)} 次 · {tools.slice(0, 3).map(item => `${item.name} ×${item.count}`).join(' · ')}{tools.length > 3 ? ' 等' : ''}</summary>
                    <ul>{tools.map(item => <li key={item.name}>{item.name} ×{item.count}{item.error ? ' · 有失败' : ''}</li>)}</ul>
                  </details>
                ) : null}
                {questions.map(question => (
                  <QuestionCard
                    key={question.toolCallId}
                    question={question}
                    pending={answer.isPending}
                    onAnswer={value => answer.mutate({ toolCallId: question.toolCallId, ...value })}
                  />
                ))}
              </div>
            );
          })}
          {messages.data?.running ? <div className="m ai"><span className="typing"><i /><i /><i /></span></div> : null}
          {error ? <div className="login-error">{error}</div> : null}
          {notice ? <div className="ok-note">{notice}</div> : null}
        </div>
        <div className="compose">
          <textarea
            value={input}
            placeholder="例如：搭建一个特色盒子发布流程。用户提交申请给杜龙，他通过后 AI 开始部署，研发测试审核通过后完成。"
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <button className="btn pri" disabled={!input.trim() || submitting} onClick={submit}>发送</button>
        </div>
      </div>

      <div className="preview">
        <div className="pv-hd">
          <input
            ref={titleInput}
            className="pv-name"
            aria-label="工作台标题"
            value={titleDraft}
            placeholder="工作台标题"
            onChange={event => setTitleDraft(event.target.value)}
            onBlur={() => {
              const title = titleDraft.trim();
              if (!title) { setTitleDraft(model?.name ?? ''); return; }
              if (model && title !== model.name) rename.mutate(title);
            }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
          />
          <button
            className="pv-edit-title"
            type="button"
            aria-label="修改标题"
            title="修改标题"
            onClick={() => { titleInput.current?.focus(); titleInput.current?.select(); }}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
          </button>
          <span className={`tag${model?.status === 'published' && !model.draftChanges ? ' new' : model?.draftChanges ? ' draft' : ''}`}>{model?.status === 'published' ? (model.draftChanges ? `v${model.version} 草稿 · 有未发布修改` : `v${model.version} 已发布`) : '草稿'}</span>
          {canPublish && model ? (
            <select className="visibility-select" aria-label="工作台可见性" title="工作台可见性" value={model.visibility ?? 'organization'} disabled={setVisibility.isPending} onChange={event => setVisibility.mutate(event.target.value as 'private' | 'team' | 'organization')}>
              <option value="private">仅自己</option>
              <option value="team">团队可见</option>
              <option value="organization">组织可见</option>
            </select>
          ) : null}
          {canPublish ? (
            <button
              className="btn pri sm"
              disabled={!model || problems.length > 0}
              onClick={() => setPublishOpen(true)}
            >
              发布
            </button>
          ) : null}
        </div>
        <div className="pv-sub">{model ? `${model.assignees?.length ?? model.memberCount ?? 0} 人 · 由对话创建` : '正在读取…'}</div>
        <ResearchPanel workbenchId={workbenchId} />

        {model ? (
          <div className="wf-chain wf-source">
            <span className="wf-chain-label">任务源</span>
            <div className="wf-chain-card source">
              <div className="wf-card-hd">
                <b>任务源</b>
                <button className="chain-hook-icon" type="button" aria-label="查看任务源 Webhook" title="查看任务源 Webhook" onClick={() => setStartHookOpen(true)}>
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></svg>
                </button>
              </div>
              <span>外部数据 · {model.flow.triggerStageId ? model.flow.stages.find(stage => stage.id === model.flow.triggerStageId)?.name ?? '未关联步骤' : '固定 Webhook'}</span>
            </div>
          </div>
        ) : null}

        {!model ? <div className="empty">正在读取蓝图…</div> : null}
        {model && !model.flow.stages.length ? (
          <div className="empty"><b>还没有流程</b>在左边描述业务，助手会写出阶段、规则和决策链。</div>
        ) : null}

        {model?.flow.stages.length ? (
          <>
            <div className={`wf-stages${model.flow.stages.length > 5 ? ' wide' : ''}`}>
              {[...model.flow.stages].sort((a, b) => a.order - b.order).map(stage => {
                const rule = stage.human ? model.capability.rules.find(item => item.id === stage.human!.gate) : undefined;
                const party = stage.counterparty
                  ? model.flow.chains.find(chain => chain.id === stage.counterparty!.chainId)?.nodes.find(node => node.id === stage.counterparty!.nodeId)
                  : undefined;
                const external = Boolean(party);
                const confirmations = (model.flow.confirmations ?? []).filter(point => point.stageId === stage.id);
                return (
                  <div className={`wf-stage${external ? ' external' : ''}`} key={stage.id}>
                    <b>{stage.name}{external ? <span className="wf-ext">外部</span> : null}</b>
                    <span className="wf-agent-label">助手办</span>
                    <p>{stage.agent.actions.join('，')}</p>
                    <div className={`wf-stage-skills${stage.skills?.length ? '' : ' empty'}`}>
                      技能：{stage.skills?.length ? stage.skills.map((id, index) => (
                        <span key={id}>{index ? ' · ' : ''}<button className="skill-open" onClick={() => setSkillDetail(id)}>{model.capability.skills.find(skill => skill.id === id)?.name ?? id}</button></span>
                      )) : '未绑定'}
                    </div>
                    {confirmations.length ? (
                      <div className={`wf-confirm${external ? ' external' : ''}`}>
                        <span className="wf-confirm-label">确认卡点</span>
                        {confirmations.map(point => (
                          <div className="wf-confirm-row" key={point.id}>
                            <b>{point.kind === 'self' ? `自己确认 · ${rule?.label ?? '内部确认'}` : `等 ${point.actor} ${point.need === 'approved' ? '确认' : '回复'}`}</b>
                          </div>
                        ))}
                      </div>
                    ) : <div className={`wf-confirm${external ? ' external' : ''}`}><span className="wf-confirm-none">无确认卡点</span></div>}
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
                    <div className="wf-card-hd">
                      <b>{point.kind === 'self' ? '我（工作台用户）' : point.actor}</b>
                      <button className="chain-hook-icon" type="button" aria-label={`查看${point.label} Webhook`} title="查看确认点 Webhook" onClick={() => setConfirmationHook({ id: point.id, label: point.label })}>
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></svg>
                      </button>
                    </div>
                    <span>{point.kind === 'self' ? '自己确认' : point.role}</span>
                    <em>{point.kind === 'self' ? stage?.name ?? '本步骤' : `${point.need === 'approved' ? '确认' : '回复'} · ${stage?.name ?? '本步骤'}`}</em>
                    <span className="wf-chain-desc">{point.description}</span>
                  </div>
                );
              })}
              {!(model.flow.confirmations ?? []).length ? <span className="wf-chain-empty">还没有确认点</span> : null}
            </div>
            <div className="builder-config">
              <div className="cfg-card">
                <b>工作台级技能</b>
                <div className="cfg-chips">{workbenchSkills.length ? workbenchSkills.map(skill => <button className="skill-open" key={skill.id} onClick={() => setSkillDetail(skill.id)}>{skill.name}</button>) : <em>无（通用技能可放这里）</em>}</div>
              </div>
              <div className="cfg-card">
                <b>系统连接</b>
                <div className="cfg-chips">{model.capability.connectors.length ? model.capability.connectors.map(connector => <span key={connector.id}>{connector.name}</span>) : <em>未接系统</em>}</div>
              </div>
              <div className="cfg-card">
                <b>知识库</b>
                <div className="cfg-chips">{(model.capability.knowledge ?? []).length ? model.capability.knowledge!.map(item => <button className="skill-open" key={item.id} onClick={() => setKnowledgeDetail({ id: item.id, name: item.name })}>{item.name}</button>) : <em>未连接知识库</em>}</div>
              </div>
            </div>
            {model.capability.rules.length ? (
              <div className="builder-list">
                <b>规则</b>
                <ul>{model.capability.rules.map(rule => <li key={rule.id}><span>{rule.label}</span><em>{rule.ask}</em></li>)}</ul>
              </div>
            ) : null}
          </>
        ) : null}

        {problems.length ? (
          <div className="builder-problems">
            <b>发布前还差 {problems.length} 项</b>
            <ul>{problems.slice(0, 6).map(problem => <li key={problem}>{problem}</li>)}</ul>
          </div>
        ) : null}
      </div>

      {skillDetail ? <SkillDetailModal id={skillDetail} onClose={() => setSkillDetail(null)} /> : null}
      {knowledgeDetail ? <KnowledgeDetailModal id={knowledgeDetail.id} fallbackName={knowledgeDetail.name} onClose={() => setKnowledgeDetail(null)} /> : null}
      {startHookOpen ? <StartWebhookDialog workbenchId={workbenchId} stageName={model?.flow.triggerStageId ? model.flow.stages.find(stage => stage.id === model.flow.triggerStageId)?.name : undefined} onClose={() => setStartHookOpen(false)} /> : null}
      {confirmationHook ? <ConfirmationWebhookDialog workbenchId={workbenchId} pointId={confirmationHook.id} label={confirmationHook.label} onClose={() => setConfirmationHook(null)} /> : null}
      {model && canPublish ? (
        <PublishDialog
          blueprint={model}
          open={publishOpen}
          onClose={() => setPublishOpen(false)}
          onPublished={summary => {
            setPublishOpen(false);
            setNotice(`已发布 v${summary.version}，成员登录后可在「我的工作台」看到`);
            void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
            void queryClient.invalidateQueries({ queryKey: ['blueprint', workbenchId] });
            onPublished();
          }}
        />
      ) : null}
    </div>
  );
}
