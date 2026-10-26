import { desktop } from './Desktop';
import { ChatMenu, type ChatMode } from './ChatMenu';
import { useConnectionRecovery } from './useConnectionRecovery';
import { Modal } from './Modal';
import { toolInvocations, toolValue, taskReports } from './tool-invocations';
import { htmlPreviewDocument } from './file-preview';
import { RecentArtifact } from './ArtifactIcon';

import { Schedules } from "./Schedules";
import { useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode, lazy, Suspense } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageCircle, Settings, ArrowUp, Plus, X, FileText, ArrowUpRight, Download, Check, Clock3, ChevronDown, LoaderCircle, Reply, Copy, PanelRight, CircleDot, Shapes, MoreHorizontal } from 'lucide-react';
import { Markdown } from './Markdown';
import { artifactKind } from './artifact-preview';
import { SettingsPanel } from './SettingsPanel'
import { api, login, request } from './api';
import { BrowserCard, BrowserPanel, releaseReloadedBrowserControls } from './Browser';
import { ConnectorAuthorizationCard } from './ConnectorAuthorizationCard';
import { createRequestId } from './request-id';
import { Avatar, type AvatarState } from './Avatar';
import { ConfirmationCard } from './ConfirmationCard';
import { CHANNEL_STATUS_LABELS, TASK_LABELS, type BrowserCard as BrowserCardData, type Attachment, type Conversation, type DebugEntry, type Profile, type Task, type WorkSummary, type UserMessage } from '../shared/types';

const Goals = lazy(() => import('./Goals'));
const Artifacts = lazy(() => import('./Artifacts'));
const AskUserQuestionCard = lazy(() => import('./AskUserQuestionCard'));

type SendDraft = { requestId: string; content: string; attachments: Attachment[]; quote: UserMessage | null };

const motion = (): ScrollBehavior => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => { const media = window.matchMedia(query); const update = () => setMatches(media.matches); media.addEventListener('change', update); return () => media.removeEventListener('change', update); }, [query]);
  return matches;
}

const date = (value: string) => new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const time = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
function IconButton({ title, children, onClick, active }: { title: string; children: ReactNode; onClick: () => void; active?: boolean }) { return <button className={`icon-button ${active ? 'active' : ''}`} title={title} aria-label={title} aria-current={active ? 'page' : undefined} onClick={onClick}>{children}<span>{title}</span></button>; }

function RefreshWarning({ pending, onRetry, children }: { pending: boolean; onRetry: () => void; children: ReactNode }) {
  return <div className="refresh-error" role="alert">{children}<button disabled={pending} onClick={onRetry}>{pending ? '正在重试…' : '重试'}</button></div>;
}

export function App() {
  const offline = useConnectionRecovery();
  const client = useQueryClient();
  const profile = useQuery({ queryKey: ['profile'], queryFn: () => request<{ user: Profile | null }>('/api/auth/me'), retry: false });
  const user = profile.data?.user;
  useEffect(() => {
    if (desktop && profile.isSuccess) void desktop.authChanged().catch(() => undefined);
  }, [user?.id, profile.isSuccess]);
  const [loginError, setLoginError] = useState('');
  const logging = useMutation({ mutationFn: login, onSuccess: () => { setLoginError(''); void client.invalidateQueries({ queryKey: ['profile'] }); }, onError: e => setLoginError(e.message) });
  if (profile.isPending) return <div className="loading-screen"><LoaderCircle className="spin" /><span>正在连接</span></div>;
  if (profile.error && !profile.data) return <div className="loading-screen" role="alert"><span>连接未完成，请重试</span><button className="secondary-button" disabled={profile.isFetching} onClick={() => { void profile.refetch(); }}>{profile.isFetching ? '正在连接…' : '重新连接'}</button></div>;
  if (!user) return <div className="login-screen"><div className="login-panel"><Avatar /><div className="login-eyebrow">你的个人助手</div><h1>交代一件事，<br />接着做你的事。</h1><p>消息、任务进展和文件，都会留在这里。</p><button className="login-button" disabled={logging.isPending} onClick={() => logging.mutate()}>{logging.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUpRight size={17} />}{logging.isPending ? '等待登录' : '登录并开始'}</button>{logging.isPending && desktop && <button onClick={() => void desktop?.cancelLogin()}>取消登录</button>}{(loginError || profile.error) && <p className="error" role="alert">{loginError || '连接未完成，请刷新重试'}</p>}<small>使用 Blade 账号登录</small></div></div>;
  return <>{offline && <div className="offline-banner" role="status">网络已断开，输入已保留。恢复网络后会重新连接。</div>}<Workspace key={user.id} user={user} /></>;
}

function Workspace({ user }: { user: Profile }) {
  useEffect(() => { releaseReloadedBrowserControls(); }, []);
  const client = useQueryClient();
  const snapshot = useQuery({ queryKey: ['snapshot'], queryFn: () => api.snapshot.query() });
  const touch = useMedia('(pointer: coarse)');
  const narrow = useMedia('(max-width:700px)');
  useEffect(() => { void api.proactive.initialize.mutate({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).catch(() => {}); }, [user.id]);
  const [page, setPage] = useState<'chat' | 'artifacts' | 'goals'>('chat');
  const [goalsPending, startGoalTransition] = useTransition();
  const recentArtifacts = useQuery({ queryKey: ['artifacts', 'recent'], queryFn: () => api.artifacts.query({ limit: 6 }) });
  const [mode, setMode] = useState<ChatMode>('normal');
  const [connection, setConnection] = useState('connecting');
  const [conversationId, setConversationId] = useState('');
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [selectedWork, setSelectedWork] = useState<WorkSummary | null>(null);
  const [showRight, setShowRight] = useState(() => {
    try {
      const saved = localStorage.getItem('pa.activityPanelOpen');
      if (saved !== null) return saved === 'true';
    } catch { /* Layout preferences must not prevent the app from opening. */ }
    return false;
  });
  useEffect(() => {
    try { localStorage.setItem('pa.activityPanelOpen', String(showRight)); } catch { /* Storage may be unavailable. */ }
  }, [showRight]);
  const channelEvents = useQuery({ queryKey: ['channelEvents'], queryFn: () => api.channelEvents.query(), enabled: mode === 'events' });
  const [optimistic, setOptimistic] = useState<UserMessage | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  const [showSchedules,setShowSchedules] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState('');
  const reset = useMutation({ mutationFn: () => api.reset.mutate({ conversationId: snapshot.data!.conversations.find(c => !c.taskId)!.id }), onSuccess: () => setConfirmReset(false), onError: e => setResetError(e.message) });
  const [preview, setPreview] = useState<Attachment | null>(null);
  const [browser, setBrowser] = useState<BrowserCardData | null>(null);
  useEffect(() => {
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const scan = async () => {
      try { const result = await request<{ changed: boolean }>('/api/browser/cards'); if (!cancelled && result.changed) void client.invalidateQueries({ queryKey: ['snapshot'] }); } catch { /* Retry discovery independently of turn completion. */ }
      if (!cancelled) timer = setTimeout(() => { void scan(); }, 5000);
    };
    void scan(); return () => { cancelled = true; clearTimeout(timer); };
  }, [client]);
  const [fullArtifact, setFullArtifact] = useState<Attachment | null>(null);
  const browserOpen = page === 'chat' && !!browser && !fullArtifact;
  const panelOpen = page === 'chat' && showRight && !fullArtifact && !browserOpen;
  const openChat = () => {
    setPage('chat'); setFullArtifact(null); setMode('normal');
    if (narrow) setShowRight(false);
  };
  const [quote, setQuote] = useState<UserMessage | null>(null);
  const [copiedMessage, setCopiedMessage] = useState<string | null>(null);
  useEffect(() => {
    if (!copiedMessage) return;
    const timer = window.setTimeout(() => setCopiedMessage(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedMessage]);
  async function copyMessage(message: UserMessage) {
    try { await navigator.clipboard.writeText(message.content); setCopiedMessage(message.id); }
    catch { setError('复制未完成，请重试'); }
  }
  const [older, setOlder] = useState<UserMessage[]>([]);
  const [debugOlder, setDebugOlder] = useState<DebugEntry[]>([]);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Attachment[]>([]);
  const [error, setError] = useState('');
  const [unread, setUnread] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [uploadLabel, setUploadLabel] = useState('');
  const [loadingDebugOlder, setLoadingDebugOlder] = useState(false);
  const [hasOlder, setHasOlder] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasDebugOlder, setHasDebugOlder] = useState(true);
  const activityToggle = useRef<HTMLButtonElement>(null);
  const activityClose = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (panelOpen && narrow) {
      activityClose.current?.focus({ preventScroll: true });
    }
  }, [panelOpen, narrow]);
  const closeActivity = () => {
    setShowRight(false);
    requestAnimationFrame(() => activityToggle.current?.focus({ preventScroll: true }));
  };
  const uploadController = useRef<AbortController | null>(null);
  const viewVersion = useRef(0);
  const positions = useRef(new Map<string, number>());
  const currentView = useRef('normal');
  const inputFile = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const lastSequence = useRef(0);
  const sendRequest = useRef<{ id: string; payload: string } | null>(null);
  useEffect(() => {
    if (mode === 'normal' && nearBottom.current) requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
  }, [panelOpen]);
  const data = snapshot.data;
  useLayoutEffect(() => {
    const el = textarea.current; if (!el) return;
    const resize = () => { const top = el.scrollTop; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 150)}px`; el.scrollTop = top; };
    resize(); const observer = new ResizeObserver(resize); observer.observe(el); return () => observer.disconnect();
  }, [text]);
  useEffect(() => () => { viewVersion.current++; uploadController.current?.abort(); }, []);
  useEffect(() => { if (optimistic && data?.messages.some(m => m.id === optimistic.id)) setOptimistic(null); }, [data, optimistic]);
  const selectedConversation = conversationId || data?.conversations.find(c => !c.taskId)?.id || '';
  const selectedConversationRef = useRef(selectedConversation); selectedConversationRef.current = selectedConversation;
  const viewKey = mode === 'debug' ? `debug:${selectedConversation}` : mode;
  useLayoutEffect(() => {
    const el = scroll.current; if (!el || currentView.current === viewKey) return;
    el.scrollTop = positions.current.get(viewKey) ?? (mode === 'normal' ? el.scrollHeight : 0);
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110; currentView.current = viewKey;
  }, [viewKey, mode]);
  const currentConversation = data?.conversations.find(c => c.id === selectedConversation);
  const debug = useQuery({ queryKey: ['debug', selectedConversation], queryFn: () => api.debug.query({ conversationId: selectedConversation }), enabled: mode === 'debug' && !!selectedConversation });
  useEffect(() => {
    if (!data) return;
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const invalidate = (key: string) => {
      pending.add(key);
      timer ??= setTimeout(() => {
        timer = undefined;
        for (const queryKey of pending) void client.invalidateQueries({ queryKey: [queryKey] });
        pending.clear();
      }, 200);
    };
    const subscription = api.changes.subscribe({ lastEventId: String(data.cursor) }, {
      onData: event => {
        if (event.data.kind === 'reset') {
          viewVersion.current++; uploadController.current?.abort(); setUploading(false); setUploadLabel('');
          if (inputFile.current) inputFile.current.value = '';
          setLoadingOlder(false); setLoadingDebugOlder(false); positions.current.clear();
          setConversationId(''); setSelectedTask(null); setSelectedWork(null); setOptimistic(null); setPreview(null); setFullArtifact(null); setBrowser(null); setQuote(null);
          setOlder([]); setDebugOlder([]); setFiles([]); setText(''); setError(''); setUnread(0);
          setHasOlder(true); setHasDebugOlder(true); lastSequence.current = 0; sendRequest.current = null;
          invalidate('channelEvents');
          invalidate('artifacts');
          client.removeQueries({ queryKey: ['question'] }); client.removeQueries({ queryKey: ['debug'] }); client.removeQueries({ queryKey: ['taskProgress'] }); client.removeQueries({ queryKey: ['workDebugEntries'] });
          client.removeQueries({ queryKey: ['schedules'] }); setShowSchedules(false);
          client.removeQueries({ queryKey: ['goals'] }); setPage('chat');
          invalidate('snapshot'); return;
        }
        if (event.data.kind === 'goals') invalidate('goals');
        if (event.data.kind === 'rules') invalidate('rules');
        if (event.data.kind === 'push') invalidate('pushTokens');
        if (event.data.kind === 'channel') invalidate('channelEvents');
        if (event.data.kind === 'state') { invalidate('snapshot'); invalidate('question'); invalidate('artifacts'); invalidate('workDetail'); invalidate('workDebugEntries'); }
        if (event.data.kind === 'debug') { invalidate('debug'); invalidate('taskProgress'); invalidate('workDetail'); invalidate('workDebugEntries'); }
      },
      onConnectionStateChange: state => setConnection(state.state),
      onError: err => { setConnection('error'); if (err.data?.code === 'UNAUTHORIZED') void client.invalidateQueries({ queryKey: ['profile'] }); },
    });
    return () => { clearTimeout(timer); subscription.unsubscribe(); };
  }, [!!data, client]);
  useEffect(() => {
    if (!data || mode !== 'normal') return;
    const latest = data.messages.at(-1)?.sequence ?? 0;
    if (latest > lastSequence.current) {
      if (nearBottom.current || !lastSequence.current) { requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }); setUnread(0); }
      lastSequence.current = latest;
    }
  }, [data, mode]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || mode !== 'normal') { setUnread(0); return; }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bottom = el.getBoundingClientRect().bottom;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 12;
        setUnread(atBottom ? 0 : [...el.querySelectorAll('.message-list .message-group')].filter(message => message.getBoundingClientRect().bottom > bottom + 1).length);
      });
    };
    el.addEventListener('scroll', measure, { passive: true });
    const resize = new ResizeObserver(() => {
      if (nearBottom.current) el.scrollTop = el.scrollHeight;
      measure();
    });
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    measure();
    return () => { cancelAnimationFrame(frame); el.removeEventListener('scroll', measure); resize.disconnect(); };
  }, [data?.messages, older, optimistic, mode, panelOpen]);
  useEffect(() => { setDebugOlder([]); setHasDebugOlder(true); setLoadingDebugOlder(false); }, [selectedConversation]);
  const send = useMutation({
    mutationFn: (draft: SendDraft) => api.send.mutate({ requestId: draft.requestId, content: draft.content, attachments: draft.attachments.map(file => file.id), replyTo: draft.quote?.id }),
    onSuccess: async () => {
      sendRequest.current = null;
      await client.invalidateQueries({ queryKey: ['snapshot'] });
    },
    onError: (e, draft) => {
      if (sendRequest.current?.id !== draft.requestId) return;
      setError(e.message);
      setText(draft.content); setFiles(draft.attachments); setQuote(draft.quote);
      setOptimistic(previous => previous ? { ...previous, delivery: 'uncertain' } : null);
    },
  });
  async function upload(selected: FileList | null) {
    if (!selected || uploading) return;
    const batch = Array.from(selected); const version = viewVersion.current;
    const controller = new AbortController(); uploadController.current = controller;
    setUploading(true); setError('');
    try {
      if (files.length + batch.length > 10) throw new Error('每条消息最多 10 个附件');
      const large = batch.find(file => file.size > 20 * 1024 * 1024);
      if (large) throw new Error(`${large.name} 超过 20 MB`);
      for (const [index, file] of batch.entries()) {
        setUploadLabel(`正在上传 ${index + 1}/${batch.length} · ${file.name}`);
        const body = new FormData(); body.append('file', file);
        const uploaded = await request<Attachment>('/api/files', { method: 'POST', body, signal: controller.signal });
        if (version !== viewVersion.current || controller.signal.aborted) return;
        setFiles(previous => [...previous, uploaded]);
      }
    } catch (e) { if (version === viewVersion.current && !controller.signal.aborted) setError((e as Error).message); }
    finally { if (version === viewVersion.current) { setUploading(false); setUploadLabel(''); if (inputFile.current) inputFile.current.value = ''; } }
  }
  function submit() {
    if (!snapshot.data || reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)) return;
    const value = { content: text, attachments: files.map(f => f.id), replyTo: quote?.id };
    const serialized = JSON.stringify(value);
    try {
      if (sendRequest.current?.payload !== serialized) sendRequest.current = { id: createRequestId(), payload: serialized };
    } catch { setError('无法准备消息，请刷新页面后重试。'); return; }
    nearBottom.current = true; setMode('normal');
    setOptimistic({ id: sendRequest.current!.id, sequence: (data?.messages.at(-1)?.sequence ?? 0) + 1, role: 'user', content: text, attachments: files, replyTo: quote?.id ?? null, createdAt: new Date().toISOString(), delivery: 'pending' });
    requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
    setText(''); setFiles([]); setQuote(null); setError('');
    textarea.current?.focus();
    send.mutate({ requestId: sendRequest.current!.id, content: text, attachments: files, quote });
  }
  function openTask(task: Task) { setSelectedTask(task); }
  async function loadOlder() {
    const before = messages[0]?.sequence; if (!before || loadingOlder) return;
    const version = viewVersion.current; const anchor = scroll.current?.querySelector('.message-group'); const top = anchor?.getBoundingClientRect().top ?? 0;
    setLoadingOlder(true); setError('');
    try {
      const page = await api.history.query({ before }); if (version !== viewVersion.current) return;
      setOlder(existing => [...page, ...existing]); setHasOlder(page.length === 100);
      requestAnimationFrame(() => { if (version === viewVersion.current && anchor?.isConnected && scroll.current) scroll.current.scrollTop += anchor.getBoundingClientRect().top - top; });
    } catch (e) { if (version === viewVersion.current) setError((e as Error).message); }
    finally { if (version === viewVersion.current) setLoadingOlder(false); }
  }
  async function loadDebugOlder() {
    const before = entries[0]?.id; if (!before || loadingDebugOlder) return;
    const version = viewVersion.current; const conversation = selectedConversation;
    setLoadingDebugOlder(true); setError('');
    try {
      const page = await api.debug.query({ conversationId: conversation, before });
      if (version === viewVersion.current && conversation === selectedConversationRef.current) { setDebugOlder(existing => [...page, ...existing]); setHasDebugOlder(page.length === 100); }
    } catch (e) { if (version === viewVersion.current && conversation === selectedConversationRef.current) setError((e as Error).message); }
    finally { if (version === viewVersion.current && conversation === selectedConversationRef.current) setLoadingDebugOlder(false); }
  }
  function locateQuote(id: string) {
    const target = document.getElementById(`message-${id}`);
    if (!target) { setError('引用的消息不在当前记录中，请加载更早消息后查看'); return; }
    target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'center', behavior: motion() });
  }
  async function logout() {
    await desktop?.forget();
    await request('/api/auth/logout', { method: 'POST' });
    await client.cancelQueries();
    client.removeQueries({ predicate: query => query.queryKey[0] !== 'profile' });
    client.setQueryData(['profile'], { user: null });
  }
  const loggingOut = useMutation({ mutationFn: logout });
  const messages = [...new Map([...older, ...(optimistic && !data?.messages.some(m => m.id === optimistic.id) ? [optimistic] : []), ...(data?.messages ?? [])].map(m => [m.id, m])).values()].sort((a, b) => a.sequence - b.sequence);
  const entries = [...new Map([...debugOlder, ...(debug.data ?? [])].map(e => [e.id, e])).values()].sort((a, b) => a.id - b.id);
  const events = channelEvents.data ?? [];
  const pendingEvents = events.filter(e => e.status === 'pending').length;
  const linked = new Set(data?.works.flatMap(w => w.taskIds) ?? []);
  const activityItems: (Task & { work?: WorkSummary })[] = [...(data?.works ?? []).map(w => ({ ...w, instruction: '', error: null, work: w })), ...(data?.tasks.filter(t => !linked.has(t.id)) ?? [])].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  const groups = new Map<string, (Task & { work?: WorkSummary })[]>();
  for (const task of activityItems) { const label = date(task.updatedAt); groups.set(label, [...(groups.get(label) ?? []), task]); }
  const activeTasks = data?.tasks.filter(t => ['queued', 'running', 'waiting'].includes(t.status)) ?? [];
  const main = data?.conversations.find(c => !c.taskId);
  const lastMessage = messages.at(-1);
  const showThinking = lastMessage?.role === 'user' && (
    lastMessage.delivery === 'pending' ||
    (connection === 'pending' && main?.activity?.phase === 'working')
  );
  const workingConversations = data?.conversations.filter(c => c.activity?.phase === 'working' && (!c.taskId || activeTasks.some(t => t.id === c.taskId && t.status === 'running'))) ?? [];
  const workers = activeTasks.filter(t => t.status === 'running').map(t => workingConversations.find(c => c.taskId === t.id)).filter(c => c !== undefined);
  const focused = workers.find(c => c.activity?.detail) ?? workers[0] ?? workingConversations.find(c => c.id === main?.id);
  const reconnecting = connection !== 'pending' || focused?.activity?.phase === 'reconnecting' || data?.conversations.some(c => c.activity?.phase === 'reconnecting' && (c.status === 'running' || activeTasks.some(t => t.id === c.taskId && t.status === 'running')));
  const awaitingDelivery = messages.some(m => m.role === 'user' && m.delivery === 'pending');
  const working = !reconnecting && (!!focused || awaitingDelivery || activeTasks.some(t => t.status === 'running'));
  const statusText = reconnecting ? '正在重新连接' : (focused?.taskId ? focused.activity?.detail : undefined) || focused?.activity?.description || (awaitingDelivery ? '正在接收消息' : activeTasks.some(t => t.status === 'running') ? '正在处理' : activeTasks.some(t => t.status === 'waiting') ? '等待补充信息' : activeTasks.some(t => t.status === 'queued') ? '等待处理' : '已连接');
  const [celebrating, setCelebrating] = useState(false);
  const previousWork = useRef<boolean | null>(null);
  const previousTasks = useRef<string[]>([]);
  const busy = working || activeTasks.length > 0;
  useEffect(() => {
    if (!data) return;
    if (previousWork.current === true && !busy && !reconnecting &&
        (previousTasks.current.length
          ? previousTasks.current.every(id => data.tasks.find(task => task.id === id)?.status === 'succeeded')
          : main?.status === 'completed')) {
      setCelebrating(true);
    }
    if (busy) setCelebrating(false);
    if (!reconnecting) {
      previousWork.current = busy;
      previousTasks.current = activeTasks.map(task => task.id);
    }
  }, [data, busy, reconnecting, main?.status]);
  useEffect(() => {
    if (!celebrating) return;
    const timer = window.setTimeout(() => setCelebrating(false), 12000);
    return () => window.clearTimeout(timer);
  }, [celebrating]);
  const avatarState: AvatarState = reconnecting ? 'idle' : working
    ? focused?.activity?.animation === 'working' ? 'working' : 'thinking'
    : activeTasks.some(task => task.status === 'queued') ? 'thinking' : celebrating ? 'done' : 'idle';
  const otherCount = Math.max(0, activeTasks.length - (focused?.taskId ? 1 : 0));
  const activeNav = showSettings ? 'settings' : showSchedules ? 'schedules' : fullArtifact ? 'preview' : page;
  return <Suspense fallback={<div className="loading-screen" role="status">正在加载…</div>}><div className={`workspace ${browserOpen ? 'browser-open' : panelOpen ? 'panel-open' : 'panel-closed'} ${page === 'chat' && data && !messages.length ? 'empty-chat' : ''}`}>
    {page === 'chat' && !fullArtifact && <button ref={activityToggle} aria-expanded={showRight} className={`assistant-profile ${showRight ? 'docked' : 'floating'}`} aria-label={showRight ? '收起活动面板' : '展开活动面板'} onClick={() => setShowRight(v => !v)}>
      <Avatar state={avatarState} /><div className="assistant-identity"><h2>我的助手</h2><div className="connection-label" role="status">{working ? <WorkingDots /> : <span className={reconnecting ? 'offline-dot' : 'online-dot'} />}<span className="assistant-action" title={statusText}>{reconnecting ? '正在重新连接' : focused?.activity?.description || statusText}</span>{otherCount > 0 && <small>另有 {otherCount} 项任务</small>}</div></div>
    </button>}
    <nav className="rail" aria-label="应用导航">
      <button className="rail-brand" aria-label="返回聊天" onClick={openChat}><span className="brand-mark"><MessageCircle size={21} strokeWidth={2.2} /></span><span className="brand-name">个人助手<span>陪你把事情做好</span></span></button>
      <div className="rail-main">
        <IconButton title="聊天" active={activeNav === 'chat'} onClick={openChat}><MessageCircle size={22} /></IconButton>
        <IconButton title="生成内容" active={activeNav === 'artifacts'} onClick={() => { setPage('artifacts'); setFullArtifact(null); }}><Shapes size={22} /></IconButton>
        <IconButton title={goalsPending ? '正在加载目标' : '目标'} active={activeNav === 'goals'} onClick={() => startGoalTransition(() => { setPage('goals'); setFullArtifact(null); })}>{goalsPending ? <LoaderCircle className="spin" size={22} /> : <CircleDot size={22} />}</IconButton>
        <IconButton title="定时任务" active={activeNav === 'schedules'} onClick={() => setShowSchedules(true)}><Clock3 size={22} /></IconButton>
        {!!recentArtifacts.data?.items.length && <div className="rail-recent" role="group" aria-label="最近生成内容">{recentArtifacts.data.items.map(file => <RecentArtifact key={file.id} file={file} active={activeNav === 'preview' && fullArtifact?.id === file.id} onOpen={() => setFullArtifact(file)} />)}</div>}
        {recentArtifacts.isError && <button className="icon-button" title="重新加载最近生成内容" aria-label="重新加载最近生成内容" onClick={() => { void recentArtifacts.refetch(); }}><FileText size={20} /></button>}
      </div>
      <div className="rail-bottom"><IconButton title="设置" active={activeNav === 'settings'} onClick={() => setShowSettings(true)}><Settings size={22} /></IconButton><button className="account-button" title={user.name} aria-label="打开账号设置" onClick={() => setShowSettings(true)}><span className="user-avatar">{user.name.slice(0, 1)}</span><span className="account-name">{user.name}</span><MoreHorizontal size={17} /></button></div>
    </nav>
    <main hidden={page !== 'chat' || !!fullArtifact} className="chat"><header className="chat-header"><div className="header-actions"><ChatMenu mode={mode} onModeChange={setMode} pendingEvents={pendingEvents} baUrl={main?.baUrl} /><button className="mobile-activity" aria-expanded={showRight} aria-controls="activity-panel" aria-label="查看活动" onClick={() => setShowRight(v => !v)}><PanelRight size={19} /></button></div></header>
      <div className="conversation" ref={scroll} onScroll={() => { const el = scroll.current!; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110; positions.current.set(currentView.current, el.scrollTop); }}>
        {data?.conversations.filter(c => c.configurationError).map(c => <div className="error" role="alert" key={c.id}><p>{c.taskId ? `${c.title}：` : ''}{mode === 'debug' ? c.configurationError : '助手无法处理新消息。消息已保留，请联系管理员处理。'}</p></div>)}
        {snapshot.isPending ? <div className="empty"><LoaderCircle className="spin" size={24} /><p>正在加载消息</p></div> : snapshot.error && !data && mode === 'normal' ? <div className="empty"><p>消息加载失败</p><button disabled={snapshot.isFetching} onClick={() => { void snapshot.refetch(); }}>{snapshot.isFetching ? '正在加载…' : '重新加载'}</button></div> : mode === 'normal' ? <div className="message-list">{snapshot.error && <RefreshWarning pending={snapshot.isFetching} onRetry={() => { void snapshot.refetch(); }}>消息暂未更新，已保留当前内容。</RefreshWarning>}
          {!!messages.length && hasOlder && (older.length || (data?.messages.length ?? 0) === 100) && <button className="load-older" disabled={loadingOlder} onClick={() => { void loadOlder(); }}>{loadingOlder ? '加载中' : '查看更早消息'}</button>}
          {!messages.length && <div className="empty conversation-empty"><span className="welcome-eyebrow">把琐事交给我，把时间留给你</span><h2>今天，有什么想一起完成的？</h2><p>写点东西、整理资料，或安排接下来的事。</p><div className="starter-prompts">{[
            ['写一封邮件', '帮我给导师写封邮件，约一次讨论课题进展的时间，语气自然简洁。'],
            ['整理资料', '我想把手头的资料整理成一份清晰的汇报，请帮我理清思路。'],
            ['安排提醒', '我想安排一个工作日的提醒，帮我确定一下提醒内容和时间。'],
          ].map(([label, prompt]) => <button key={label} onClick={() => { setText(prompt); textarea.current?.focus(); }}><span>{label}</span><ArrowUpRight size={15} /></button>)}</div></div>}
          {messages.map((message, i) => {
            if (message.connector) return <div key={message.id} id={`message-${message.id}`} className="message-group assistant"><ConnectorAuthorizationCard messageId={message.id} card={message.connector} /></div>;
            if (message.browser) return <div key={message.id} id={`message-${message.id}`} tabIndex={-1} className="message-group assistant">
              {(i === 0 || date(messages[i - 1].createdAt) !== date(message.createdAt)) && <div className="time-divider">{date(message.createdAt)}</div>}
              <BrowserCard browser={message.browser} onOpen={() => { setShowRight(false); setBrowser(message.browser!); }} />
            </div>;
            const quotedMessage = message.replyTo ? messages.find(m => m.id === message.replyTo) : undefined;
            const actions = <div className="message-actions">{message.role === 'assistant' && <>
              <button title="引用回复" aria-label="引用回复" disabled={send.isPending} onClick={() => { setQuote(message); textarea.current?.focus(); }}><Reply size={18} /></button>
              {message.content && <button title={copiedMessage === message.id ? '已复制' : '复制消息'} aria-label={copiedMessage === message.id ? '已复制' : '复制消息'} onClick={() => { void copyMessage(message); }}>{copiedMessage === message.id ? <Check size={18} /> : <Copy size={18} />}</button>}
            </>}</div>;
            return <div key={message.id} id={`message-${message.id}`} tabIndex={-1} className={`message-group ${message.role}`} data-delivery={message.delivery}>
              {(i === 0 || date(messages[i - 1].createdAt) !== date(message.createdAt)) && <div className="time-divider">{date(message.createdAt)}</div>}
              {message.askUserQuestion ? <article className={`message ask-user-question-message ${message.role}`}><Suspense fallback={<div className="question-loading" role="status"><LoaderCircle className="spin" size={17} /><span>正在加载问题…</span></div>}><AskUserQuestionCard messageId={message.id} question={message.askUserQuestion} /></Suspense>{actions}</article> : message.confirmation ? <article className={`message confirmation-message ${message.role}`}><ConfirmationCard messageId={message.id} confirmation={message.confirmation}>
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </ConfirmationCard>{actions}</article> : (message.content || message.replyTo) && <article className={`message ${message.role}`}><div className="message-bubble">
                {message.replyTo && <button className="quoted-message" onClick={() => locateQuote(message.replyTo!)}>↩ {(quotedMessage?.askUserQuestion?.questions[0]?.question || quotedMessage?.content || quotedMessage?.confirmation?.title)?.slice(0, 80) || '引用的消息'}</button>}
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </div>{actions}</article>}
              {message.attachments.map(file => <article className={`message message-file ${message.role}`} key={file.id}><button className="attachment" onClick={() => setPreview(file)}><div className="file-badge">{file.name.split('.').pop()?.slice(0, 5).toUpperCase() || 'FILE'}</div><div><strong title={file.name}>{file.name}</strong><small>{formatSize(file.size)} · 点击预览</small></div><ArrowUpRight size={17} /></button>{actions}</article>)}
              {message.role === 'user' && <div className="delivery-status" role="status">{message.delivery !== 'sent' && <>{message.delivery !== 'failed' && <LoaderCircle className="spin" size={11} />}{message.delivery === 'pending' ? '发送中' : message.delivery === 'uncertain' ? '发送确认中' : '发送未完成'}</>}</div>}
            </div>;
          })}
          {showThinking && <div className="thinking-indicator" role="status" aria-label="助手正在处理当前消息"><WorkingDots /></div>}
        </div> : mode === 'debug' ? <div className="debug-list"><div className="debug-tabs">{data?.conversations.map(c => <button key={c.id} className={selectedConversation === c.id ? 'selected' : ''} onClick={() => setConversationId(c.id)}>{c.title}</button>)}</div><div className="debug-caption"><span>执行记录 · 只读</span>{currentConversation?.baUrl && <a href={currentConversation.baUrl} target="_blank" rel="noopener noreferrer">在 BA 中查看 ↗</a>}</div>{debug.error && debug.data && <RefreshWarning pending={debug.isFetching} onRetry={() => { void debug.refetch(); }}>执行记录暂未更新，已保留当前内容。</RefreshWarning>}{(error || snapshot.error) && <div className="error trace" role="alert">{error || snapshot.error?.message}</div>}{data?.conversations.find(c => c.id === selectedConversation)?.error && <div className="error trace">{data.conversations.find(c => c.id === selectedConversation)!.error}</div>}{hasDebugOlder && entries.length >= 100 && <button className="load-older" disabled={loadingDebugOlder} onClick={() => { void loadDebugOlder(); }}>{loadingDebugOlder ? '正在加载…' : '查看更早记录'}</button>}{debug.isPending ? <p className="muted">正在加载</p> : debug.error && !debug.data ? <div className="empty"><p className="error">记录加载失败</p><button disabled={debug.isFetching} onClick={() => { void debug.refetch(); }}>{debug.isFetching ? '正在加载…' : '重新加载'}</button></div> : !entries.length ? <div className="empty"><p>收到任务后，执行记录会显示在这里。</p></div> : entries.map(entry => <div className="trace" key={entry.id}><div className="trace-header"><strong>{DEBUG_LABELS[entry.kind] ?? entry.kind}</strong><time>{time(entry.createdAt)}</time></div><pre>{JSON.stringify(entry.data, null, 2)}</pre></div>)}</div> : mode === 'events' ? <div className="event-list"><div className="debug-caption"><span>外部推送 · 只读</span><span className="muted">共 {events.length} 条{pendingEvents ? ` · ${pendingEvents} 条待处理` : ''}</span></div>{channelEvents.isPending ? <p className="muted">正在加载</p> : channelEvents.error ? <p className="error">记录加载失败，请重试</p> : !events.length ? <div className="empty"><p>外部推送的事件会显示在这里。</p></div> : events.map(event => <article className="event-row" key={event.id}><div className="event-head"><span className={`event-status ${event.status}`}>{CHANNEL_STATUS_LABELS[event.status] ?? event.status}</span>{!event.pushSource && <span className={`channel-badge ${event.chatType === 'group' ? 'group' : ''}`}>{event.chatType === 'group' ? '群聊' : '私聊'}</span>}<strong className="event-chat" title={event.chatId}>{event.pushSource ?? event.title}</strong><span className="event-platform">{event.pushSource ? `${event.pushSource} · ${event.messageId}` : event.platform}</span><time className="event-time">{time(event.createdAt)}</time></div><div className="event-body">{event.content ? <p className="event-content">{event.content}</p> : <p className="muted">（无正文）</p>}{event.mentionsMe && <span className="event-mention">@ 我</span>}{event.reason && <span className="event-reason" title="路由判定">{event.reason}</span>}</div><div className="event-foot"><span title={event.senderId || undefined}>{event.pushSource ? '外部推送' : event.senderName || event.senderId || '未知发送者'}</span><code title={event.eventUid}>{event.pushSource ? event.messageId : event.eventUid}</code></div></article>)}</div> : null}
      </div>
      <div className="message-jump-dock">{unread > 0 && mode === 'normal' && <button className="unread" aria-label={`下方还有 ${unread} 条消息，跳到最新消息`} onClick={() => { nearBottom.current = true; scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: motion() }); }}>{unread}条消息 <ChevronDown size={14} /></button>}</div>
      <div className="composer-wrap">{error && mode === 'normal' && <p className="composer-error error" role="alert">{error}</p>}{!!files.length && <div className="pending-files">{files.map(file => <div key={file.id}><FileText size={14} /><span title={file.name}>{file.name}</span><button aria-label={`移除 ${file.name}`} onClick={() => { setFiles(previous => previous.filter(f => f.id !== file.id)); textarea.current?.focus(); }} disabled={send.isPending}><X size={13} /></button></div>)}</div>}
        <div className="composer">{quote && <div className="composer-quote"><div><span className="quote-author">正在回复我的助手</span><p>{quote.askUserQuestion?.questions[0]?.question || quote.content || quote.confirmation?.title || '附件消息'}</p></div><button aria-label="取消引用" title="取消引用" disabled={send.isPending} onClick={() => { setQuote(null); textarea.current?.focus(); }}><X size={16} /></button></div>}<input type="file" ref={inputFile} multiple hidden onChange={e => { void upload(e.target.files); }} /><button className="attach-button" aria-label="添加附件" disabled={!data || reset.isPending || uploading || send.isPending} onClick={() => inputFile.current?.click()}>{uploading ? <LoaderCircle className="spin" size={20} /> : <Plus size={22} />}</button><textarea ref={textarea} value={text} rows={1} maxLength={64000} enterKeyHint={touch ? 'enter' : 'send'} disabled={!data || reset.isPending} readOnly={send.isPending} aria-busy={send.isPending} placeholder={quote?.askUserQuestion ? '回复这个问题，也可以选择上方选项' : '发消息，或交代一件事…'} aria-label="给助手发消息" onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && quote && !send.isPending) { e.preventDefault(); setQuote(null); } if (e.key === 'Enter' && !touch && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); submit(); } }} /><button className="send-button" aria-label="发送" disabled={!data || reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)} onClick={submit}>{send.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={19} />}</button></div>
        <div className="composer-note" role="status" title={uploadLabel}>{uploading ? uploadLabel : connection === 'connecting' ? '正在连接…' : connection === 'error' ? '连接中断，正在重连…' : mode === 'debug' ? '输入仍发送给主助手' : ''}</div>
      </div>
    </main>
    {page === 'artifacts' && <Suspense fallback={<div className="empty"><LoaderCircle className="spin" size={24} /><p>正在加载生成内容</p></div>}><Artifacts hidden={!!fullArtifact} onOpen={setFullArtifact} /></Suspense>}
    {panelOpen && <aside id="activity-panel" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeActivity(); } }} aria-label="活动" className="right-panel open"><button ref={activityClose} className="panel-close" aria-label="关闭活动面板" onClick={closeActivity}><X size={18} /></button><div className="activity-list"><div className="activity-heading">活动<span>{activityItems.filter(t => ['queued','running','waiting'].includes(t.status)).length} 项进行中</span></div>{!activityItems.length && <div className="activity-empty">任务进展会留在这里。</div>}{[...groups].map(([day, tasks]) => <section key={day}><h3 className="activity-day">{day}</h3>{tasks.map(task => {
      const activity = data?.conversations.find(c => c.taskId === task.id)?.activity;
      const running = task.status === 'running' && !reconnecting && activity?.phase !== 'reconnecting';
      return <button className={`activity ${selectedTask?.id === task.id || selectedWork?.id === task.id ? 'selected' : ''}`} key={task.id} onClick={() => task.work ? setSelectedWork(task.work) : openTask(task)}><div className="activity-icon">{running ? <WorkingDots /> : task.status === 'succeeded' ? <Check size={17} /> : ['stopped', 'failed'].includes(task.status) ? <CircleDot size={16} /> : <Clock3 size={17} />}</div><div><strong title={task.title}>{task.title}</strong><p>{task.status === 'running' ? reconnecting || activity?.phase === 'reconnecting' ? '正在重新连接' : activity?.detail || activity?.description || '正在处理' : TASK_LABELS[task.status]}</p><time dateTime={task.updatedAt} title={new Date(task.updatedAt).toLocaleString('zh-CN')}>{time(task.updatedAt)}</time></div></button>;
    })}</section>)}<div className="right-footer">一个会话，持续跟进。</div></div></aside>}
    {browserOpen && <BrowserPanel key={browser!.conversationId} browser={browser!} onClose={() => setBrowser(null)} />}
    {page === 'goals' && !fullArtifact && <Goals onTask={openTask} onPreview={setPreview} onArrange={text => { openChat(); setText(text); textarea.current?.focus(); }} />}
    {showSchedules && <Modal title="定时任务" wide onClose={()=>setShowSchedules(false)}><Schedules onArrange={text=>{setShowSchedules(false);setText(text);}} /></Modal>}
    {showSettings && <Modal title="设置" wide className="settings-dialog" onClose={() => setShowSettings(false)}><SettingsPanel accountId={user.id} accountName={user.name} onError={setError} onReset={() => { setShowSettings(false); setResetError(''); setConfirmReset(true); }} onLogout={() => loggingOut.mutate()} logoutBusy={loggingOut.isPending} logoutError={loggingOut.error?.message} isAdmin={user.isAdmin} resetBusy={loggingOut.isPending || send.isPending || uploading || !main} /></Modal>}
    {confirmReset && <Modal title="重置助手？" dismissible={!reset.isPending} onClose={() => { if (!reset.isPending) setConfirmReset(false); }}><p className="reset-description">将清空消息、附件、目标、任务、定时安排及全部执行记录，停止当前任务和后续定时触发，并重新开始对话。此操作无法撤销。</p>{resetError && <p className="error" role="alert">{resetError}</p>}<div className="reset-actions"><button className="secondary-button" data-autofocus disabled={reset.isPending} onClick={() => setConfirmReset(false)}>取消</button><button className="danger-button" disabled={reset.isPending} onClick={() => reset.mutate()}>{reset.isPending ? <><LoaderCircle className="spin" size={14} />正在重置</> : '确认重置'}</button></div></Modal>}
    {fullArtifact && <FilePreview key={fullArtifact.id} file={fullArtifact} fullscreen onClose={() => setFullArtifact(null)} />}
    {preview && <FilePreview key={preview.id} file={preview} onClose={() => setPreview(null)} />}
    {selectedWork && <WorkProgress key={selectedWork.id} conversations={data?.conversations ?? []} work={data?.works.find(w => w.id === selectedWork.id) ?? selectedWork} onClose={() => setSelectedWork(null)} onPreview={setPreview} onTask={openTask} />}
    {selectedTask && <TaskProgress task={data?.tasks.find(t => t.id === selectedTask.id) ?? selectedTask} baUrl={data?.conversations.find(c => c.taskId === selectedTask.id)?.baUrl} onClose={() => setSelectedTask(null)} />}
  </div></Suspense>;
}

function WorkingDots() { return <span className="working-dots" aria-hidden="true"><i /><i /><i /></span>; }

type SelectedWorkStep = { id: string | number; toolId?: string; conversationId?: string; taskId?: string | null; description: string; kind?: 'task' | 'report' | 'overview'; content?: string };

function WorkProgress({ work, conversations, onClose, onPreview, onTask }: { work: WorkSummary; conversations: Conversation[]; onClose: () => void; onPreview: (file: Attachment) => void; onTask: (task: Task) => void }) {
  const [selectedStep, setSelectedStep] = useState<SelectedWorkStep | null>(null);
  const detail = useQuery({ queryKey: ['workDetail', work.id], queryFn: () => api.workDetail.query({ id: work.id }) });
  const mainSteps = detail.data?.steps.filter(step => !step.taskId) ?? [];
  return <Modal title={work.title} onClose={onClose} className="work-progress-modal" titleAction={<span className="task-progress-status">{TASK_LABELS[work.status]}</span>}>
    {detail.isPending ? <p role="status" className="muted">正在加载…</p> : detail.error ? <div className="empty"><p>工作详情加载失败</p><button onClick={() => void detail.refetch()}>重试</button></div> : detail.data && <div className="work-progress-grid">
      <section className="work-steps" aria-label="工作步骤">{!mainSteps.length ? <ol className="task-progress-list">{[{ label: '已开始', icon: <CircleDot size={15} /> }, ...(detail.data.tasks.length ? [{ label: '委派任务', icon: <Shapes size={15} /> }] : []), { label: TASK_LABELS[work.status], icon: work.status === 'succeeded' ? <Check size={15} /> : <CircleDot size={15} /> }].map((node, index) => <li key={index}><button className="work-step-button" aria-pressed={selectedStep?.id === `overview:${index}`} onClick={() => setSelectedStep({ id: `overview:${index}`, kind: 'overview', description: node.label })}><span className="task-progress-icon">{node.icon}</span><span>{node.label}</span></button></li>)}</ol> : <ol className="task-progress-list">{mainSteps.map(step => <li key={step.id}><button className="work-step-button" aria-pressed={selectedStep?.id === step.id} onClick={() => setSelectedStep(step)}><span className="task-progress-icon">{step.completed ? <Check size={15} /> : <WorkingDots />}</span><span>{step.description}</span></button></li>)}</ol>}
        {detail.data.tasks.map((task, index) => <section key={task.id} className="work-subagent" aria-label={`子智能体 ${String(index + 1).padStart(2, '0')}`}><h4>子智能体 {String(index + 1).padStart(2, '0')}</h4><button className="work-source" onClick={() => onTask(task)}>{task.title} ↗</button><div className="task-boundary-node"><button className="work-step-button" aria-pressed={selectedStep?.id === `task:${task.id}`} onClick={() => setSelectedStep({ id: `task:${task.id}`, taskId: task.id, kind: 'task', description: '任务', content: task.instruction })}><span className="task-progress-icon"><CircleDot size={15} /></span><span>任务</span></button></div><TaskProgressSteps task={task} selectedId={selectedStep?.taskId === task.id ? String(selectedStep.id) : undefined} onSelect={step => setSelectedStep({ ...step, taskId: task.id })} /><div className="task-boundary-node"><button className="work-step-button" aria-pressed={selectedStep?.id === `report:${task.id}`} onClick={() => setSelectedStep({ id: `report:${task.id}`, taskId: task.id, kind: 'report', description: '报告任务产出' })}><span className="task-progress-icon"><FileText size={15} /></span><span>报告任务产出</span></button></div></section>)}
      </section>
      <section className="work-result" aria-label={selectedStep && selectedStep.kind !== 'overview' ? "工具调用详情" : "工作成果"}>{selectedStep && selectedStep.kind !== 'overview' ? <WorkToolDetails step={selectedStep} conversations={conversations.filter(c => selectedStep.kind === 'report' ? !c.taskId : selectedStep.conversationId ? c.id === selectedStep.conversationId : selectedStep.taskId ? c.taskId === selectedStep.taskId : !c.taskId || work.taskIds.includes(c.taskId))} onBack={() => setSelectedStep(null)} /> : <><h3>成果与说明</h3>{detail.data.files.length > 0 && <div className="work-files">{detail.data.files.map(file => <button key={file.id} onClick={() => onPreview(file)}><FileText size={22} /><span><strong>{file.name}</strong><small>{formatSize(file.size)} · 点击预览</small></span><ArrowUpRight size={15} /></button>)}</div>}<div className="markdown"><Markdown>{detail.data.markdown}</Markdown></div></>}</section>
    </div>}
  </Modal>;
}

function TaskProgress({ task, baUrl, onClose }: { task: Task; baUrl?: string | null; onClose: () => void }) {
  return <Modal title={task.title} onClose={onClose} className="task-progress-modal" titleAction={baUrl && <a className="task-ba-link" href={baUrl} target="_blank" rel="noopener noreferrer" aria-label="在 BA 中打开原始会话" title="在 BA 中打开原始会话"><ArrowUpRight size={17} /></a>}><div className="task-progress-status">{TASK_LABELS[task.status]}</div>
    <div className="task-progress-body"><TaskProgressSteps task={task} /></div>
  </Modal>;
}

function TaskProgressSteps({ task, selectedId, onSelect }: { task: Task; selectedId?: string; onSelect?: (step: { id: string; description: string }) => void }) {
  const progress = useQuery({ queryKey: ['taskProgress', task.id], queryFn: () => api.taskProgress.query({ taskId: task.id }) });
  return <>{progress.isPending ? <div className="empty" role="status"><LoaderCircle className="spin" size={20} /><p>正在加载进度…</p></div> : progress.error ? <div className="empty"><p>进度加载失败</p><button disabled={progress.isFetching} onClick={() => { void progress.refetch(); }}>{progress.isFetching ? '正在加载…' : '重新加载'}</button></div> : !progress.data.length ? <p className="muted">暂无工具调用进度</p> : <ol className="task-progress-list">{progress.data.map(step => <li key={step.id}>{onSelect ? <button className="work-step-button" aria-pressed={selectedId === step.id} onClick={() => onSelect(step)}><span className="task-progress-icon" aria-label={step.completed ? '调用结束' : '执行中'}>{step.completed ? <Check size={15} /> : <WorkingDots />}</span><span>{step.description}</span></button> : <><span className="task-progress-icon" aria-label={step.completed ? '调用结束' : '执行中'}>{step.completed ? <Check size={15} /> : <WorkingDots />}</span><p>{step.description}</p></>}</li>)}</ol>}</>;
}

function WorkToolDetails({ step, conversations, onBack }: { step: SelectedWorkStep; conversations: Conversation[]; onBack: () => void }) {
  const calls = useQuery({
    queryKey: ['workDebugEntries', conversations.map(c => c.id)],
    enabled: step.kind !== 'task',
    queryFn: async () => (await Promise.all(conversations.map(async conversation => {
      const entries: DebugEntry[] = [];
      let before: number | undefined;
      for (;;) {
        const page = await api.debug.query({ conversationId: conversation.id, before });
        entries.unshift(...page);
        if (page.length < 100) break;
        before = page[0].id;
      }
      return entries;
    }))).flat(),
  });
  const tools = calls.data && conversations.flatMap(c => toolInvocations(calls.data.filter(entry => entry.conversationId === c.id)));
  const reports = step.kind === 'report' && calls.data ? taskReports(calls.data, step.taskId!) : [];
  const tool = tools?.find(tool => tool.id === (step.toolId ?? step.id));
  return <div className="work-tool-details"><button className="work-source" onClick={onBack}>← 返回成果与说明</button><h3>{step.description}</h3>
    {step.kind === 'task' ? <section className="markdown"><Markdown>{step.content ?? ''}</Markdown></section> : calls.isPending ? <p role="status">正在加载调用详情…</p> : calls.error ? <div><p>调用详情加载失败</p><button onClick={() => void calls.refetch()}>重试</button></div> : step.kind === 'report' ? reports.length ? reports.map((report, index) => <section key={index} className="markdown"><Markdown>{report}</Markdown></section>) : <p className="muted">暂无任务产出提交记录</p> : !tool ? <p className="muted">未找到这一步的原始调用记录。</p> : <><section><h4>工具调用参数 <small>{tool.name}</small></h4><pre>{toolValue(tool.arguments)}</pre></section><section><h4>返回结果</h4><pre>{toolValue(tool.result)}</pre></section></>}
  </div>;
}

const DEBUG_LABELS: Record<string, string> = { user: '用户输入', assistant: '智能体输出', tool: '工具结果', error: '运行错误', delegated: '任务委派', appended: '追加指令', stopped: '任务已停止', published_message: '发布用户消息', connection_error: '连接信息', delivery_uncertain: '发送确认' };
function formatSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }
function FilePreview({ file, onClose, fullscreen = false }: { file: Attachment; onClose: () => void; fullscreen?: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [content, setContent] = useState(''); const [blobUrl, setBlobUrl] = useState(''); const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); let objectUrl = ''; setError(''); setBlobUrl(''); setContent('');
    void fetch(`/api/files/${file.id}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('文件加载失败');
      const bytes = await response.blob();
      const text = file.mime.startsWith('text/') || file.mime === 'application/json' || artifactKind(file) === 'markdown' ? await bytes.text() : '';
      if (controller.signal.aborted) return;
      setContent(text);
      const source = file.mime === 'text/html' ? htmlPreviewDocument(text) : bytes;
      objectUrl = URL.createObjectURL(new Blob([source], { type: file.mime })); setBlobUrl(objectUrl);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id, file.mime, attempt]);
  const actions = <div className="file-preview-actions"><span>{formatSize(file.size)}</span><a className="secondary-button" href={`/api/files/${file.id}`} download={file.name}><Download size={16} />下载</a></div>;
  const body = <div className="preview-content">{error ? <div className="empty" role="alert"><p className="error">{error}</p><button onClick={() => setAttempt(n => n + 1)}>重新加载</button></div> : !blobUrl ? <div className="empty" role="status"><LoaderCircle className="spin" size={22} /><p>正在加载预览…</p></div> : file.mime === 'text/html' ? <iframe title={file.name} sandbox="allow-scripts" referrerPolicy="no-referrer" src={blobUrl} className="html-preview" /> : file.mime.startsWith('image/') ? <img className="image-preview" src={blobUrl} alt={file.name} onError={() => setError('图片无法预览，可下载原文件查看')} /> : artifactKind(file) === 'markdown' ? <div className="markdown preview-markdown"><Markdown>{content}</Markdown></div> : file.mime.startsWith('text/') || file.mime === 'application/json' ? <pre className="text-preview">{content}</pre> : <div className="empty"><FileText size={30} /><p>下载后查看此文件</p></div>}</div>;
  return fullscreen ? <section className="artifact-fullscreen" aria-label={`预览 ${file.name}`}><header><h2 title={file.name}>{file.name}</h2>{actions}<button className="icon-button" aria-label="关闭预览" onClick={onClose}><X size={20} /></button></header>{body}</section> : <Modal title={file.name} titleAction={actions} className="file-preview-modal" onClose={onClose} wide>{body}</Modal>;
}
