import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, logout } from './api';
import { Login } from './Login';
import { Desk } from './Desk';
import { Studio } from './Studio';
import { MyWorkbenches } from './MyWorkbenches';
import { WorkbenchOverview } from './WorkbenchOverview';
import { BLUEPRINT, INITIAL_ITEMS, PAGES } from './mock';
import type { PageDef, WorkItem } from './types';
import { AiMark } from './ui';
import { deriveBaton, ruleOf } from '../shared/blueprint';

type Mode = 'home' | 'workbench' | 'studio';

const STUDIO_GLOBAL_PANES = new Set(['list', 'new', 'teams', 'skills', 'knowledge', 'connectors', 'members', 'running', 'audit', 'feedback']);

function routeFromHash(): { mode: Mode; id?: string; pane?: string } {
  const hash = window.location.hash;
  if (hash === '#/studio' || hash === '#/studio/') return { mode: 'studio' };
  if (hash.startsWith('#/studio/')) {
    const [first, second] = hash.slice('#/studio/'.length).split('/').map(part => decodeURIComponent(part));
    if (first && STUDIO_GLOBAL_PANES.has(first)) return { mode: 'studio', pane: first };
    return { mode: 'studio', id: first, pane: second };
  }
  const workbench = /^#\/workbench\/(.+)$/.exec(hash);
  if (workbench) return { mode: 'workbench', id: decodeURIComponent(workbench[1]!) };
  return { mode: 'home' };
}

export function App() {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.me.query(), retry: false });
  const previousUser = useRef<string | null>(null);
  const [route, setRoute] = useState(routeFromHash);
  const mode = route.mode;
  const [items, setItems] = useState<WorkItem[]>(INITIAL_ITEMS);
  const [pages, setPages] = useState<PageDef[]>(PAGES);
  const [appTheme, setAppTheme] = useState<'light' | 'dark'>(() => localStorage.getItem('oa-app-theme') === 'dark' ? 'dark' : 'light');

  const user = me.data ?? null;
  const isAdmin = Boolean(user?.is_admin);

  useEffect(() => { localStorage.setItem('oa-app-theme', appTheme); }, [appTheme]);

  useEffect(() => {
    if (previousUser.current && previousUser.current !== user?.id) queryClient.clear();
    previousUser.current = user?.id ?? null;
  }, [user?.id, queryClient]);

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  if (me.isPending) {
    return <div className="splash"><AiMark size={34} /><span>正在确认身份…</span></div>;
  }
  if (!user) {
    return <Login onDone={() => { queryClient.clear(); void me.refetch(); }} />;
  }

  const switchMode = (next: 'home' | 'studio') => {
    setRoute({ mode: next });
    window.location.hash = next === 'studio' ? '#/studio' : '#/desk';
  };

  const openWorkbench = (id: string) => {
    setRoute({ mode: 'workbench', id });
    window.location.hash = `#/workbench/${encodeURIComponent(id)}`;
  };

  const approve = (id: string) => {
    setItems(current => current.map(item => {
      if (id !== item.id) return item;
      const baton = deriveBaton(item, BLUEPRINT);
      const rule = baton.side === 'us' && baton.kind === 'human' ? ruleOf(BLUEPRINT, baton.ruleId) : undefined;
      const stageId = rule?.id === 'quote-30w' ? 'negotiating' : rule?.id === 'abandon' ? 'renewal' : item.stageId;
      const pending = rule?.id === 'first-reply'
        ? { waitingReply: true }
        : rule?.id === 'abandon'
          ? { agent: '已转入培育名单，助手继续观察这家客户' }
          : undefined;
      return {
        ...item,
        stageId,
        pending,
        draft: undefined,
        next: rule?.id === 'first-reply'
          ? '回复已发出，等对方确认时间'
          : rule?.id === 'quote-30w'
            ? '报价已发出，等对方走合同'
            : rule?.id === 'abandon'
              ? '已转入培育名单，助手继续观察'
              : '已确认，助手继续推进',
        timeline: [...(item.timeline ?? []), { time: '刚刚', text: `${name}确认：${rule?.label ?? '继续推进'}` }],
      };
    }));
  };

  const addRadar = () => {
    setPages(current => current.some(page => page.kind === 'matrix')
      ? current
      : [...current, { id: 'radar', title: '机会雷达', kind: 'matrix', tag: '矩阵', mine: true }]);
  };

  const name = user.display_name || user.username;

  return (
    <div className="app" data-app-theme={appTheme}>
      <header className="atop">
        <div className="logo">
          <AiMark size={30} />
          <span>Blade</span>
          <em>组织智能体</em>
        </div>
        <span className="org">领铄智能</span>
        <div className="switch">
          <button className={mode === 'home' || mode === 'workbench' ? 'on' : ''} onClick={() => switchMode('home')}>我的工作台</button>
          <button className={mode === 'studio' ? 'on' : ''} onClick={() => switchMode('studio')}>工坊</button>
        </div>
        <div className="me">
          <button className={`theme-toggle${appTheme === 'dark' ? ' is-dark' : ''}`} type="button" role="switch" aria-checked={appTheme === 'dark'} onClick={() => setAppTheme(theme => theme === 'dark' ? 'light' : 'dark')} title={appTheme === 'dark' ? '切换到白色主题' : '切换到黑色主题'} aria-label={appTheme === 'dark' ? '切换到白色主题' : '切换到黑色主题'}>
            <span className="theme-toggle-track"><span className="theme-toggle-thumb">{appTheme === 'dark' ? '☾' : '☀'}</span></span>
          </button>
          {isAdmin ? <span className="admin-badge">管理员</span> : null}
          <span>{name}</span>
          <span className="av" style={{ background: '#B5651D' }}>{name.slice(0, 1)}</span>
          <button className="logout" onClick={() => { queryClient.clear(); void logout().then(() => me.refetch()); }}>退出</button>
        </div>
      </header>

      {mode === 'studio' ? <Studio initialWorkbenchId={route.id} initialPane={route.pane} admin={isAdmin} memberId={user.id} /> : null}
      {mode === 'home' ? (
        <MyWorkbenches
          name={name}
          admin={isAdmin}
          onOpen={openWorkbench}
          onStudio={() => switchMode('studio')}
        />
      ) : null}
      {mode === 'workbench' && route.id ? (
        route.id === BLUEPRINT.id ? (
          <Desk name={name} blueprint={BLUEPRINT} pages={pages} items={items} onApprove={approve} onAddRadar={addRadar} onExternalConfirm={(itemId, chainId, nodeId) => { setItems(current => current.map(item => item.id === itemId ? { ...item, chains: item.chains.map(chain => chain.chainId === chainId ? { ...chain, nodes: { ...chain.nodes, [nodeId]: 'approved' } } : chain) } : item)); }} />
        ) : (
          <WorkbenchOverview id={route.id} name={name} memberId={user.id} onBack={() => switchMode('home')} />
        )
      ) : null}
    </div>
  );
}
