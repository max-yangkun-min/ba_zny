import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { Builder } from './Builder';
import { Members } from './Members';
import { WorkbenchSkills } from './WorkbenchSkills';
import { WorkbenchRules } from './WorkbenchRules';
import { WorkbenchConnectors } from './WorkbenchConnectors';
import { WorkbenchKnowledge } from './WorkbenchKnowledge';
import { GlobalConnectors } from './GlobalConnectors';
import { GlobalKnowledge } from './GlobalKnowledge';
import { Teams } from './Teams';
import { BuilderGuide } from './BuilderGuide';
import { RunningWorkbenches } from './RunningWorkbenches';
import type { BlueprintSummary } from '../shared/summary';

type Pane = 'list' | 'guide' | 'builder' | 'blueprints' | 'feedback' | 'skills' | 'connectors' | 'knowledge' | 'audit' | 'members' | 'running' | 'workbench-skills' | 'workbench-rules' | 'workbench-knowledge';

const PANE_TO_ROUTE: Record<Pane, string> = {
  list: 'list', guide: 'new', builder: 'builder', blueprints: 'teams', feedback: 'feedback', skills: 'skills', connectors: 'connectors', knowledge: 'knowledge', audit: 'audit', members: 'members', running: 'running',
  'workbench-skills': 'skills', 'workbench-rules': 'rules', 'workbench-knowledge': 'knowledge',
};

function routePane(pane: string | undefined, workbenchId: string | undefined): Pane {
  if (workbenchId) {
    if (pane === 'skills') return 'workbench-skills';
    if (pane === 'rules') return 'workbench-rules';
    if (pane === 'knowledge') return 'workbench-knowledge';
    if (pane === 'members' || pane === 'connectors' || pane === 'builder' || pane === 'running') return pane;
    return 'builder';
  }
  if (pane === 'list' || pane === 'teams' || pane === 'new') return pane === 'teams' ? 'blueprints' : pane === 'new' ? 'guide' : 'list';
  if (pane === 'skills' || pane === 'knowledge' || pane === 'connectors' || pane === 'members' || pane === 'feedback' || pane === 'running') return pane;
  if (pane === 'audit') return 'list';
  return 'list';
}

export function Studio({ initialWorkbenchId, initialPane, admin, memberId }: { initialWorkbenchId?: string; initialPane?: string; admin: boolean; memberId: string }) {
  const [pane, setPane] = useState<Pane>(() => routePane(initialPane, initialWorkbenchId));
  const [builderId, setBuilderId] = useState<string | null>(initialWorkbenchId ?? null);
  const [activeId, setActiveId] = useState<string | null>(initialWorkbenchId ?? null);
  const [deleting, setDeleting] = useState<BlueprintSummary | null>(null);
  const [merged, setMerged] = useState(false);
  const [guideError, setGuideError] = useState('');
  const justCreatedId = useRef<string | null>(null);
  const [toast, setToast] = useState('');
  const queryClient = useQueryClient();
  const workbenchQuery = useQuery({ queryKey: ['blueprints'], queryFn: () => admin ? api.blueprint.list.query() : api.workbench.owned.query() });
  const globalSkills = useQuery({ queryKey: ['skills'], queryFn: () => api.skills.list.query({}) });
  const globalKnowledge = useQuery({ queryKey: ['knowledge', 'ba'], queryFn: () => api.knowledge.list.query({}) });
  const createDraft = useMutation({ mutationFn: () => api.builder.createDraft.mutate() });
  const removeWorkbench = useMutation({
    mutationFn: (id: string) => api.workbench.delete.mutate({ id }),
    onSuccess: (_result, id) => {
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
      if (activeId === id) {
        setActiveId(null);
        setBuilderId(null);
        setPane('list');
        window.location.hash = '#/studio/list';
      }
      setDeleting(null);
      showToast('工作台已删除');
    },
    onError: error => showToast(error instanceof Error ? error.message : '删除失败'),
  });

  useEffect(() => {
    const next = initialWorkbenchId ?? null;
    setActiveId(next);
    setBuilderId(next);
    setPane(routePane(initialPane, next ?? undefined));
  }, [initialWorkbenchId, initialPane]);

  useEffect(() => {
    if (!activeId || !workbenchQuery.data) return;
    if (activeId === justCreatedId.current) {
      if (workbenchQuery.data.some(item => item.id === activeId)) justCreatedId.current = null;
      else return;
    }
    if (!workbenchQuery.data.some(item => item.id === activeId)) {
      setActiveId(null);
      setBuilderId(null);
      setPane('list');
      window.location.hash = '#/studio/list';
    }
  }, [activeId, workbenchQuery.data]);
  const workbenches: BlueprintSummary[] = workbenchQuery.data ?? [];
  const active = workbenches.find(item => item.id === activeId) ?? null;
  const blueprintQuery = useQuery({
    queryKey: ['blueprint', activeId],
    queryFn: () => api.blueprint.get.query({ id: activeId! }),
    enabled: Boolean(activeId),
  });
  const blueprint = blueprintQuery.data;

  // 草稿是立即入库的；但侧栏切回“工作台”不会卸载查询，必须主动刷新列表。
  useEffect(() => {
    if (pane === 'list') void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
  }, [pane, queryClient]);

  const showToast = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast(''), 2200);
  };

  const openGuide = () => {
    setPane('guide');
    setActiveId(null);
    setBuilderId(null);
    setGuideError('');
    window.location.hash = '#/studio/new';
  };

  const createFromTopic = (topic: string) => {
    setGuideError('');
    createDraft.mutate(undefined, {
      onSuccess: summary => {
        void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
        justCreatedId.current = summary.id;
        sessionStorage.setItem(`oa-builder-prompt:${summary.id}`, topic);
        setBuilderId(summary.id);
        setActiveId(summary.id);
        setPane('builder');
        window.location.hash = `#/studio/${encodeURIComponent(summary.id)}/builder`;
        showToast('工作台已创建，正在把你的描述发给助手');
      },
      onError: error => setGuideError(error instanceof Error ? error.message : '创建失败'),
    });
  };

  const openBuilder = (workbench: BlueprintSummary) => {
    setBuilderId(workbench.id);
    setActiveId(workbench.id);
    setPane('builder');
    window.location.hash = `#/studio/${encodeURIComponent(workbench.id)}/builder`;
  };

  const showList = () => {
    setPane('list');
    setActiveId(null);
    setBuilderId(null);
    window.location.hash = '#/studio/list';
    void queryClient.invalidateQueries({ queryKey: ['blueprints'] });
  };

  const go = (next: Pane, workbenchId: string | null = activeId) => {
    setPane(next);
    const scoped = Boolean(workbenchId) && ['builder', 'workbench-skills', 'workbench-rules', 'workbench-knowledge', 'members', 'connectors'].includes(next);
    if (scoped && workbenchId) {
      setActiveId(workbenchId);
      setBuilderId(workbenchId);
      window.location.hash = `#/studio/${encodeURIComponent(workbenchId)}/${PANE_TO_ROUTE[next]}`;
      return;
    }
    if (next === 'list') {
      showList();
      return;
    }
    setActiveId(null);
    setBuilderId(null);
    window.location.hash = `#/studio/${PANE_TO_ROUTE[next]}`;
  };

  return (
    <>
      <div className="scr on" id="scr-studio">
        <aside className="studio-rail">
          {active ? (
            <>
              <button className="btn sm back-all" onClick={showList}>← 所有工作台</button>
              <div className="active-wb">
                <b>{active.name}</b>
                <span>v{active.version} · {active.position}</span>
              </div>
              <div>
                <div className="grp-h">搭建</div>
                <div className="rnav">
                  <div className={pane === 'guide' || pane === 'builder' ? 'on' : ''} onClick={openGuide}>对话搭建</div>
                </div>
              </div>
              <div>
                <div className="grp-h">能力</div>
                <div className="rnav">
                  <div className={pane === 'workbench-skills' ? 'on' : ''} onClick={() => go('workbench-skills')}>
                    技能库 <span className="cnt agent num">{blueprint?.capability.skills.length ?? 0}</span>
                  </div>
                  <div className={pane === 'workbench-knowledge' ? 'on' : ''} onClick={() => go('workbench-knowledge')}>
                    知识与资料 <span className="cnt agent num">{blueprint?.capability.knowledge?.length ?? 0}</span>
                  </div>
                  <div className={pane === 'workbench-rules' ? 'on' : ''} onClick={() => go('workbench-rules')}>
                    规则与权限 <span className="cnt agent num">{blueprint?.capability.rules.length ?? 0}</span>
                  </div>
                  <div className={pane === 'connectors' ? 'on' : ''} onClick={() => go('connectors')}>
                    系统连接 <span className="cnt agent num">{blueprint?.capability.connectors.length ?? 0}</span>
                  </div>
                </div>
              </div>
              <div>
                <div className="grp-h">运行</div>
                <div className="rnav">
                  <div className={pane === 'running' ? 'on' : ''} onClick={() => go('running')}>运行中的工作台</div>
                </div>
              </div>
              <div>
                <div className="grp-h">组织</div>
                <div className="rnav">
                  <div className={pane === 'members' ? 'on' : ''} onClick={() => go('members')}>
                    成员与岗位 <span className="cnt agent num">{blueprint?.assignees?.length ?? active.members}</span>
                  </div>
                </div>
              </div>
              <div className="foot">配置只对「{active.name}」生效</div>
            </>
          ) : (
            <>
          <div>
            <div className="grp-h">搭建</div>
            <div className="rnav">
              <div className={pane === 'list' ? 'on' : ''} onClick={showList}>
                工作台 <span className="cnt agent num">{workbenches.length}</span>
              </div>
              <div className={pane === 'guide' || pane === 'builder' ? 'on' : ''} onClick={openGuide}>
                对话搭建 {createDraft.isPending ? <span className="spin" /> : null}
              </div>
              <div className={pane === 'blueprints' ? 'on' : ''} onClick={() => go('blueprints')}>我的团队</div>
            </div>
          </div>

          <div className="rconn" onClick={() => go('connectors')} style={{ cursor: 'pointer' }}>
            <div className="rc-h"><b>系统连接</b><span>BA 实时</span></div>
            <div className="rc-note" style={{ padding: '6px 2px 10px', color: 'var(--mute)', fontSize: 12.5 }}>公司连接器直接来自 BA，不再维护本地假列表。</div>
            <button className="btn sm" onClick={() => go('connectors')}>查看全部连接器</button>
          </div>

          <div>
            <div className="grp-h">能力</div>
            <div className="rnav">
              <div className={pane === 'skills' ? 'on' : ''} onClick={() => go('skills')}>技能库 <span className="cnt agent num">{globalSkills.data?.total ?? '—'}</span></div>
              <div className={pane === 'knowledge' ? 'on' : ''} onClick={() => go('knowledge')}>知识与资料 <span className="cnt agent num">{globalKnowledge.data?.knowledgeBases.length ?? '—'}</span></div>
            </div>
          </div>

          <div>
            <div className="grp-h">运行</div>
            <div className="rnav">
              <div className={pane === 'running' ? 'on' : ''} onClick={() => go('running')}>运行中的工作台</div>
            </div>
          </div>

          <div>
            <div className="grp-h">组织</div>
            <div className="rnav">
              <div className={pane === 'members' ? 'on' : ''} onClick={() => go('members')}>成员与岗位</div>
            </div>
          </div>

</>
          )}
        </aside>

        {pane === 'guide' ? <BuilderGuide pending={createDraft.isPending} error={guideError} onSubmit={createFromTopic} /> : null}

        {pane === 'builder' && builderId ? (
          <Builder
            workbenchId={builderId}
            onBack={() => { showList(); setBuilderId(null); void queryClient.invalidateQueries({ queryKey: ['blueprints'] }); }}
            onPublished={() => { void queryClient.invalidateQueries({ queryKey: ['blueprints'] }); }}
            canPublish={blueprint?.source.authorId === memberId}
          />
        ) : null}

        {pane === 'workbench-skills' && blueprint ? <WorkbenchSkills blueprint={blueprint} /> : null}
        {pane === 'workbench-rules' && blueprint ? <WorkbenchRules blueprint={blueprint} /> : null}
        {pane === 'workbench-knowledge' && blueprint ? <WorkbenchKnowledge blueprint={blueprint} /> : null}
        {pane === 'members' ? <Members workbench={active ? { id: active.id, name: active.name } : null} /> : null}
        {pane === 'connectors' && blueprint ? <WorkbenchConnectors blueprint={blueprint} /> : null}
        {pane === 'running' ? <RunningWorkbenches workbenchId={active?.id} /> : null}

        {pane === 'list' ? (
          <WorkbenchList
            workbenches={workbenches}
            loading={workbenchQuery.isPending}
            error={workbenchQuery.error instanceof Error ? workbenchQuery.error.message : ''}
            onCreate={openGuide}
            onEdit={openBuilder}
            onDelete={setDeleting}
          />
        ) : null}
        {pane === 'blueprints' ? <Teams /> : null}
        {pane === 'feedback' ? <Feedback merged={merged} onMerge={() => { setMerged(true); showToast('已合入华东销售蓝图 v2，12 人明天早上生效'); }} /> : null}
        {pane === 'skills' ? <Skills /> : null}
        {pane === 'connectors' && !blueprint ? <GlobalConnectors /> : null}
        {pane === 'knowledge' ? <GlobalKnowledge /> : null}
      </div>
      {deleting ? (
        <div className="modal-mask" onClick={() => setDeleting(null)}>
          <div className="modal delete-modal" onClick={event => event.stopPropagation()}>
            <div className="modal-hd">
              <div><h2>删除「{deleting.name}」</h2><p>删除后会从所有人的「我的工作台」移除，且不能恢复；删除前系统会自动备份数据库。</p></div>
              <button className="close" onClick={() => setDeleting(null)}>×</button>
            </div>
            <div className="modal-ft">
              <span>确定要删除这份工作台吗？</span>
              <div><button className="btn" onClick={() => setDeleting(null)}>取消</button><button className="btn danger" disabled={removeWorkbench.isPending} onClick={() => removeWorkbench.mutate(deleting.id)}>{removeWorkbench.isPending ? '删除中…' : '确认删除'}</button></div>
            </div>
          </div>
        </div>
      ) : null}
      {toast ? <div className="toast">{toast}</div> : null}
    </>
  );
}

function formatUpdated(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 86_400_000) return `${Math.max(1, Math.floor(diff / 3_600_000))} 小时前`;
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

function WorkbenchList({ workbenches, loading, error, onCreate, onEdit, onDelete }: {
  workbenches: BlueprintSummary[];
  loading: boolean;
  error: string;
  onCreate: () => void;
  onEdit: (workbench: BlueprintSummary) => void;
  onDelete: (workbench: BlueprintSummary) => void;
}) {
  return (
    <div className="spane on">
      <div className="page">
        <div className="wb-head">
          <div>
            <h2>工作台</h2>
            <p>进入已有工作台修改，或用一段话搭一个新的；新建默认仅自己可见。</p>
          </div>
          <button className="btn pri" onClick={onCreate}>对话搭建新的</button>
        </div>
        {loading ? <div className="empty" style={{ padding: 30 }}>正在读取工作台…</div> : null}
        {error ? <div className="login-error" style={{ marginBottom: 12 }}>{error}</div> : null}
        {!loading && !error ? <div className="wl">
          <div className="wl-row head">
            <span>工作台</span><span>岗位</span><span>版本</span><span>使用人数</span><span>状态</span><span>最近更新</span><span />
          </div>
          {workbenches.map(workbench => (
            <div className="wl-row" key={workbench.id}>
              <div>
                <b>{workbench.name}</b>
                <span>{workbench.summary}</span>
              </div>
              <span>{workbench.position}</span>
              <span className="num">v{workbench.version}</span>
              <span className="num">{workbench.members} 人</span>
              <span><em className={`wb-status ${workbench.status === '已发布' && !workbench.draftChanges ? 'ok' : workbench.draftChanges ? 'draft' : ''}`}>{workbench.visibility === 'private' ? '仅自己可见' : workbench.draftChanges ? '草稿 · 待发布' : workbench.status}</em></span>
              <span>{formatUpdated(workbench.updatedAt)}</span>
              <div className="wl-actions">
                <button className="btn sm" onClick={() => onEdit(workbench)}>进入修改</button>
                <button className="btn sm danger" onClick={() => onDelete(workbench)}>删除</button>
              </div>
            </div>
          ))}
        </div> : null}
      </div>
    </div>
  );
}

function Feedback({ merged, onMerge }: { merged: boolean; onMerge: () => void }) {
  return (
    <div className="spane on">
      <div className="page">
        <h2>回流建议</h2>
        <p>员工在自己工作台上的改动、对助手建议的修改、连接的失败，都会汇总到这里。合入后，下个版本对所有人生效。</p>
        <div className="fb">
          <div className="t">把林晓的「机会雷达」加进华东销售蓝图</div>
          <div className="d">林晓用一句话给自己加了这个看板：公司发新品、客户行业出新规时，自动筛出匹配客户并备好开场白。</div>
          <div className="ev">
            <div><b className="num">5</b>位同事复制了它</div>
            <div><b className="num">38</b>次使用 · 7 天</div>
            <div><b className="num">3</b>个新商机</div>
          </div>
          <div className="acts">
            {merged ? <span className="st ok">✓ 已合入华东销售蓝图 v2，12 人明天早上生效</span> : (
              <>
                <button className="btn agent" onClick={onMerge}>合入蓝图 v2</button>
                <button className="btn">暂不处理</button>
              </>
            )}
          </div>
        </div>
        <div className="fb">
          <div className="t">首次对外回复时，31% 的销售会改动称呼和开场</div>
          <div className="d">建议在回复草稿中沿用每位销售过去的称呼习惯。</div>
          <div className="ev"><div><b className="num">31%</b>确认时被改</div><div><b className="num">212</b>次回复</div></div>
          <div className="acts"><button className="btn agent">采用建议</button><button className="btn">暂不处理</button></div>
        </div>
      </div>
    </div>
  );
}

function Skills() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<'all' | 'Hub' | '内置'>('all');
  const skills = useQuery({ queryKey: ['skills'], queryFn: () => api.skills.list.query({}) });
  const refresh = useMutation({
    mutationFn: () => api.skills.list.query({ refresh: true }),
    onSuccess: data => queryClient.setQueryData(['skills'], data),
  });
  const data = skills.data;
  const shown = (data?.skills ?? []).filter(skill => filter === 'all' || skill.source === filter);

  return (
    <div className="spane on">
      <div className="page">
        <div className="au-top">
          <div className="greet">
            <h2>公司技能库</h2>
            <p>做对过一次的办法，沉淀成公司的技能；换了人、换了岗位，拿来就能用。</p>
          </div>
          <button className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
            {refresh.isPending ? '刷新中…' : '刷新技能库'}
          </button>
        </div>

        <div className="stats" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
          <div><div className="v num">{data?.total ?? '—'}</div><div className="k">个全部技能</div></div>
          <div><div className="v num">{data?.hub ?? '—'}</div><div className="k">个 Hub 外部技能</div></div>
          <div><div className="v num">{data?.builtin ?? '—'}</div><div className="k">个内置/本地</div></div>
          <div><div className="v num">{data?.installed ?? '—'}</div><div className="k">个已安装</div></div>
        </div>
        <p style={{ color: 'var(--mute)', fontSize: 12, marginTop: -8 }}>
          内置 + Hub 全量{data?.fetchedAt ? ` · 最近读取 ${new Date(data.fetchedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''}
        </p>
        <div className="sk-filter">
          {([['all', '全部'], ['Hub', '外部 Hub'], ['内置', '内置/本地']] as const).map(([value, label]) => (
            <button key={value} className={filter === value ? 'on' : ''} onClick={() => setFilter(value)}>{label}</button>
          ))}
        </div>

        {data?.warning ? <div className="login-error" style={{ marginBottom: 12 }}>{data.warning}</div> : null}
        {skills.isError ? <div className="login-error" style={{ marginBottom: 12 }}>{skills.error instanceof Error ? skills.error.message : '读取技能库失败'}</div> : null}
        {skills.isPending ? <div className="empty" style={{ padding: 30 }}>正在从 BA 读取技能库…</div> : null}
        {!skills.isPending && !skills.isError && data && !shown.length ? <div className="empty" style={{ padding: 30 }}>这个筛选下没有技能。</div> : null}

        <div className="sk">
          {shown.map(skill => (
            <div className={`bp${skill.installed ? ' hot' : ''}`} key={skill.id}>
              <div className="t"><span>{skill.name}</span><span className="tag">{skill.source}{skill.installed ? ' · 已安装' : ''}</span></div>
              <div className="s">{skill.description || '暂无描述'}</div>
              <div className="kv">
                <span>{skill.id}</span>
                {skill.org ? <span>{skill.org}</span> : null}
                {skill.hasTools ? <span>带工具</span> : null}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
