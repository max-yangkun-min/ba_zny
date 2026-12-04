import { DeveloperModeProvider, useDeveloperMode } from './developer-mode';
import { ContextRegistry } from '@blade-hq/agent-context';
import { ContextProvider, useContextRegistry, useContextSource } from '@blade-hq/agent-context-react';
import { Assistants } from './Assistants';
import { AccountMenu } from './AccountMenu';
import { EventSubscriptions } from './EventSubscriptions';
import { ModSwitcher, ModSwitchProvider } from './ModSwitcher';
import { layoutHasHost } from '../shared/mod-layout';
import { modLayout, resolveModSelection, type Mod, type ModDraft } from '../shared/mod';
import { LayoutProvider, LayoutSource, LayoutMount, ModFailureBoundary } from './LayoutSlots';
import { TRPCClientError } from '@trpc/client';
import { modViewKey, useModState, readModStates } from './mod-state';
import { mergeMessages } from './message-history';
import { ResizablePanel, ResizablePanelGroup, ResizableSeparator, usePanelRef } from '@blade-hq/ui/composites/resizable';
import { activityConversation } from './activity';
import { previewKind } from './preview-kind';
import { AttachmentImage } from './AttachmentImage';
import { desktop, messageDevice } from './Desktop';
import { prepareExtensionAfterLogin } from './extension-preparation';
import { DesktopUpdateButton } from './DesktopUpdateButton';
import { ChatMenu, type ChatMode } from './ChatMenu';
import { useConnectionRecovery } from './useConnectionRecovery';
import { Modal } from './Modal';
import { FilePreview } from './FilePreview';
import { RecentArtifact } from './ArtifactIcon';

const Schedules = lazy(() => import('./Schedules').then(module => ({default:module.Schedules})));
const ScheduleRunRow = lazy(() => import('./ScheduleRunRow'));
import { useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode, lazy, Suspense } from 'react';
const ModPreview = lazy(() => import('./ModPreview'));
const ModWorkspace = lazy(() => import('./ModWorkspace'));
const CardMarket = lazy(() => import('./CardMarket').then(module => ({ default: module.CardMarket })));
import { MARKET_PATH } from './CardMarket';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageCircle, Menu, Settings, ArrowUp, Plus, X, FileText, ArrowUpRight, Download, Check, Clock3, ChevronDown, LoaderCircle, Reply, Copy, PanelRight, CircleDot, Shapes, Monitor } from 'lucide-react';
import { Markdown } from './Markdown';
import { SettingsPanel } from './SettingsPanel'
import { api, describeError, login, request, setRequestAccount } from './api';
import { BrowserCard, BrowserPanel, releaseReloadedBrowserControls } from './Browser';
import { McpAppView } from './McpAppView';
import { ConnectorAuthorizationCard } from './ConnectorAuthorizationCard';
import { createRequestId } from './request-id';
import { Avatar, type AvatarState } from './Avatar';
import { ConfirmationCard } from './ConfirmationCard';
import { MessageCard } from './MessageCard';
import { CHANNEL_STATUS_LABELS, TASK_LABELS, type BrowserCard as BrowserCardData, type Attachment, type DebugEntry, type Profile, type Task, type WorkSummary, type WorkStep, type UserMessage, type Conversation } from '../shared/types';

const BuiltinToolDetails = lazy(() => import('./BuiltinToolDetails'));
const Artifacts = lazy(() => import('./Artifacts'));
const AskUserQuestionCard = lazy(() => import('./AskUserQuestionCard'));

type PendingSend = { id:string; payload:string; draft:Omit<SendDraft,'requestId'> };
type SendDraft = { page?: 'chat' | 'artifacts'; conversationId?:string; mod?: import('../shared/mod').ModSelection; requestId: string; content: string; attachments: Attachment[]; quote: UserMessage | null };

const motion = (): ScrollBehavior => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => { const media = window.matchMedia(query); const update = () => setMatches(media.matches); media.addEventListener('change', update); return () => media.removeEventListener('change', update); }, [query]);
  return matches;
}

const date = (value: string) => new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const time = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
function IconButton({ title, children, onClick, active }: { title: string; children: ReactNode; onClick: () => void; active?: boolean }) { return <button className={`icon-button ${active ? 'active' : ''}`} title={title} aria-label={title} aria-current={active ? 'page' : undefined} onClick={onClick}>{children}</button>; }

function RefreshWarning({ pending, onRetry, children }: { pending: boolean; onRetry: () => void; children: ReactNode }) {
  return <div className="refresh-error" role="alert">{children}<button disabled={pending} onClick={onRetry}>{pending ? '正在重试…' : '重试'}</button></div>;
}

export function App() {
  if (location.pathname === '/mod-preview') return <Suspense fallback={<p>正在打开草稿预览…</p>}><ModPreview /></Suspense>;
  if (location.pathname === MARKET_PATH) return <Suspense fallback={<div className="loading-screen"><LoaderCircle className="spin" /><span>正在打开卡片市场</span></div>}><CardMarketPage /></Suspense>;
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  useEffect(() => {
    document.documentElement.classList.toggle('pa-windows', desktop?.isWindows === true);
    return () => document.documentElement.classList.remove('pa-windows');
  }, []);
  const offline = useConnectionRecovery();
  const client = useQueryClient();
  const profile = useQuery({ queryKey: ['profile'], queryFn: () => request<{ user: Profile | null }>('/api/auth/me'), retry: false });
  const user = profile.data?.user;
  useEffect(() => {
    if (desktop && profile.isSuccess) void desktop.authChanged().catch(() => undefined);
  }, [user?.id, profile.isSuccess]);
  useEffect(() => {
    if (user?.id) void prepareExtensionAfterLogin(user.id).catch(() => undefined);
  }, [user?.id]);
  const [loginError, setLoginError] = useState('');
  const logging = useMutation({ mutationFn: login, onSuccess: () => { setLoginError(''); void client.invalidateQueries({ queryKey: ['profile'] }); }, onError: e => setLoginError(e.message) });
  if (profile.isPending) return <div className="loading-screen"><LoaderCircle className="spin" /><span>正在连接</span></div>;
  if (profile.error && !profile.data) return <div className="loading-screen" role="alert"><span>连接未完成，请重试</span><button className="secondary-button" disabled={profile.isFetching} onClick={() => { void profile.refetch(); }}>{profile.isFetching ? '正在连接…' : '重新连接'}</button></div>;
  if (!user) return <div className="login-screen"><div className="login-panel"><Avatar /><div className="login-eyebrow">你的个人助手</div><h1>交代一件事，<br />接着做你的事。</h1><p>消息、任务进展和文件，都会留在这里。</p><button className="login-button" disabled={logging.isPending} onClick={() => logging.mutate()}>{logging.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUpRight size={17} />}{logging.isPending ? '等待登录' : '登录并开始'}</button>{logging.isPending && desktop && <button onClick={() => void desktop?.cancelLogin()}>取消登录</button>}{(loginError || profile.error) && <p className="error" role="alert">{loginError || '连接未完成，请刷新重试'}</p>}<small>使用 Blade 账号登录</small></div></div>;
  return <>{offline && <div className="offline-banner" role="status">网络已断开，输入已保留。恢复网络后会重新连接。</div>}<DeveloperModeProvider key={user.id} accountId={user.id}><AssistantWorkspace user={user} /></DeveloperModeProvider></>;
}

/**
 * The card market is its own page with a real URL, so it can be linked and
 * reloaded. It renders outside the workspace shell: a catalogue does not need
 * the chat around it.
 */
function CardMarketPage() {
  const close = () => { window.location.assign('/'); };
  return <CardMarket onClose={close} />;
}

function AssistantWorkspace({user}:{user:Profile}) {
  const [assistantId,setAssistantId]=useState(()=>new URLSearchParams(location.search).get('assistant')||undefined);
  const select=(id?:string)=>{
    const url=new URL(location.href); if(id)url.searchParams.set('assistant',id);else url.searchParams.delete('assistant');
    url.searchParams.delete('modPreview');history.replaceState(null,'',url.pathname+url.search+url.hash);setAssistantId(id);
  };
  return <Workspace key={`${user.id}:${assistantId??'main'}`} user={user} assistantId={assistantId} onSelectAssistant={select}/>;
}
type WorkspaceProps = { user: Profile; assistantId?:string; onSelectAssistant:(id?:string)=>void };
function Workspace(props: WorkspaceProps) {
  const [registry] = useState(() => new ContextRegistry(`pa:${props.user.id}:${props.assistantId ?? 'main'}`));
  return <ContextProvider registry={registry}><WorkspaceContent {...props}/></ContextProvider>;
}
function WorkspaceContent({ user, assistantId, onSelectAssistant }: WorkspaceProps) {
  const environment = useContextRegistry();
  setRequestAccount(user.id);
  useEffect(() => { releaseReloadedBrowserControls(); }, []);
  const client = useQueryClient();
  const [connection, setConnection] = useState('connecting');
  // SSE is the fast path, but a desktop client can lose the stream while the
  // HTTP API remains healthy. Poll the conversation snapshot as a fallback so
  // a completed assistant turn is still rendered without requiring a reload.
  const snapshot = useQuery({
    queryKey: ['snapshot',assistantId??'main'],
    queryFn: () => api.snapshot.query(assistantId?{conversationId:assistantId}:undefined),
    refetchInterval: connection === 'pending' ? false : 5000,
    refetchIntervalInBackground: Boolean(desktop?.isWindows),
  });
  const computers = useQuery({
    queryKey: ['desktop-computers'],
    queryFn: () => request<{ computers: { id: string; label: string; hostname: string | null; os: string | null; online: boolean }[] }>('/api/desktop/computers'),
    enabled: Boolean(desktop),
    staleTime: 15000,
    refetchInterval: 5000,
  });
  const localDesktop = useQuery({
    queryKey: ['desktop-status'],
    queryFn: () => desktop!.status(),
    enabled: Boolean(desktop),
    refetchInterval: 5000,
    retry: false,
  });
  const touch = useMedia('(pointer: coarse)');
  const narrow = useMedia(desktop?.isWindows ? '(max-width:960px)' : '(max-width:700px), (pointer: coarse) and (orientation: landscape) and (max-height:600px)');
  const mobileNavigation = useMedia('(max-width:700px), (pointer: coarse) and (orientation: landscape) and (max-height:600px)');
  const [page, setPage] = useState<'chat' | 'artifacts'>('chat');
  useContextSource(assistantId ? null : { id: 'pa:page', label: '当前页面', content: ({chat:'对话',artifacts:'文件'})[page], data: { page }, updateFormat: 'diff' });
  const recentArtifacts = useQuery({ queryKey: ['artifacts', 'recent'], queryFn: () => api.artifacts.query({ limit: 6 }) });
  const { enabled: developerMode } = useDeveloperMode();
  const [requestedMode, setMode] = useState<ChatMode>('normal');
  const mode = !developerMode && requestedMode !== 'normal' ? 'normal' : requestedMode;
  useEffect(() => { if (!developerMode && requestedMode !== 'normal') setMode('normal'); }, [developerMode, requestedMode]);
  const [conversationId, setConversationId] = useState('');
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [selectedWork, setSelectedWork] = useState<WorkSummary | null>(null);
  const [wideRight, setWideRight] = useState(() => {
    try {
      const saved = localStorage.getItem('pa.activityPanelOpen');
      if (saved !== null) return saved === 'true';
    } catch { /* Layout preferences must not prevent the app from opening. */ }
    return window.innerWidth > 960;
  });
  // Compact windows use a separate activity view without overwriting the wide
  // window preference or replacing the chat when the window is first restored.
  const [compactRight, setCompactRight] = useState(false);
  const showRight = narrow ? compactRight : wideRight;
  const setShowRight = (value: boolean | ((open: boolean) => boolean)) => {
    if (narrow) setCompactRight(value); else setWideRight(value);
  };
  useEffect(() => { setCompactRight(false); }, [narrow]);
  useEffect(() => {
    try { localStorage.setItem('pa.activityPanelOpen', String(wideRight)); } catch { /* Storage may be unavailable. */ }
  }, [wideRight]);
  const channelEvents = useQuery({ queryKey: ['channelEvents'], queryFn: () => api.channelEvents.query(), enabled: mode === 'events' });
  const [optimistic, setOptimistic] = useState<UserMessage | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [assistantsOpen,setAssistantsOpen]=useState(false);

  const [showSchedules,setShowSchedules] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState('');
  const reset = useMutation({ mutationFn: () => api.reset.mutate({ conversationId: snapshot.data!.conversations.find(c => c.role === 'main' || !c.role && !c.taskId)!.id }), onSuccess: () => setConfirmReset(false), onError: e => setResetError(e.message),
    // The reset event can be missed while the stream is disconnected. Also
    // reconcile after a failed response: the data may already have been cleared.
    onSettled: () => client.resetQueries({ queryKey: ['snapshot'] }),
  });
  const cancelPendingDelivery = useMutation({ mutationFn: (input: { conversationId: string; commandId: string }) => api.cancelPendingDelivery.mutate(input), onSuccess: () => { void snapshot.refetch(); } });
  const [preview, setPreview] = useState<Attachment | null>(null);
  const [browser, setBrowser] = useState<BrowserCardData | null>(null);
  const browserScanActive = snapshot.data?.conversations.some(c => ['running', 'waiting_for_input'].includes(c.status))
    || snapshot.data?.tasks.some(task => ['running', 'waiting'].includes(task.status));
  useEffect(() => {
    if (!browserScanActive) return;
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const scan = async () => {
      try { const result = await request<{ changed: boolean }>('/api/browser/cards'); if (!cancelled && result.changed) void client.invalidateQueries({ queryKey: ['snapshot'] }); } catch { /* Retry while work is active. */ }
      if (!cancelled) timer = setTimeout(() => { void scan(); }, 5000);
    };
    void scan(); return () => { cancelled = true; clearTimeout(timer); };
  }, [browserScanActive, client]);
  const mod = useModState(user.id, !!assistantId);
  const modsOpen = !assistantId && !!mod.selection;
  const modEntryRequested = modsOpen || new URLSearchParams(location.search).has('modPreview') || new URLSearchParams(location.hash.slice(1)).has('organizationInvite');
  const [fullArtifact, setFullArtifact] = useState<Attachment | null>(null);
  const modDefinitions=useQuery<Mod[]>({queryKey:['mods'],enabled:false});
  const modDrafts=useQuery<ModDraft[]>({queryKey:['modDrafts'],enabled:false});
  const linkedModDraft=useQuery<ModDraft>({queryKey:['modDraft',mod.selection?.draftId],enabled:false});
  const selectedMod=resolveModSelection(modDefinitions.data?.find(m=>m.id===mod.selection?.id),mod.selection,modDrafts.data?.find(d=>d.id===mod.selection?.draftId)??linkedModDraft.data);
  const selectedView=mod.selection?.view??(mod.selection?.draftId?undefined:selectedMod?.preferences.view);
  const selectedLayout=selectedMod?modLayout(selectedMod.config,selectedView):undefined;
  const previewInLayout=modsOpen&&!!mod.selection&&typeof selectedLayout==='object'&&layoutHasHost(selectedLayout,'preview',selectedView?.zoom);
  const browserInLayout=modsOpen&&!!mod.selection&&typeof selectedLayout==='object'&&layoutHasHost(selectedLayout,'browser',selectedView?.zoom);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [resizingArtifact, setResizingArtifact] = useState(false);
  const chatPanel = usePanelRef();
  const artifactPanel = usePanelRef();
  useLayoutEffect(() => {
    if (previewInLayout || !fullArtifact || (narrow && !chatCollapsed)) {
      let frame = requestAnimationFrame(() => {
        artifactPanel.current?.collapse();
        frame = requestAnimationFrame(() => chatPanel.current?.resize("100%"));
      });
      return () => cancelAnimationFrame(frame);
    }
    // Wait for the group ResizeObserver after the activity panel releases its space.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        artifactPanel.current?.expand();
        if (chatCollapsed) chatPanel.current?.collapse();
        else chatPanel.current?.expand();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [fullArtifact, chatCollapsed, narrow, artifactPanel, chatPanel,previewInLayout]);
  const openArtifact = (file: Attachment) => {
    setPage('chat'); setMode('normal'); setPreview(null); setSelectedWork(null); setBrowser(null);
    setFullArtifact(file); setChatCollapsed(narrow);
  };
  const closeArtifact = () => {
    setFullArtifact(null);
    setChatCollapsed(false);
  };
  const browserOpen = page === 'chat' && !!browser && !fullArtifact&&!browserInLayout;
  const panelOpen = page === 'chat' && showRight && !fullArtifact && !browserOpen;
  const openChat = () => {
    setPage('chat'); closeArtifact(); setMode('normal');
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
  const draftKey = `pa.modDrafts.${user.id}${assistantId?`:${assistantId}`:''}`;
  const drafts = useRef<Record<string, { text: string; files: Attachment[]; quote: UserMessage | null }>>({});
  const draftsLoaded = useRef(false);
  if (!draftsLoaded.current) {
    draftsLoaded.current = true;
    try { drafts.current = JSON.parse(sessionStorage.getItem(draftKey) ?? localStorage.getItem(draftKey) ?? '{}'); } catch { /* A broken local snapshot must not block recovery. */ }
  }
  function changeMod(value?: import('../shared/mod').ModSelection) {
    if(!value){const url=new URL(location.href);if(url.searchParams.has('modPreview')){url.searchParams.delete('modPreview');history.replaceState(null,'',url.pathname+url.search+url.hash);}}
    if (modViewKey(value) !== modViewKey(mod.current.current)) {
      viewVersion.current++; uploadController.current?.abort(); setUploading(false); setUploadLabel('');
      if (inputFile.current) inputFile.current.value = '';
      drafts.current[modViewKey(mod.current.current)] = { text, files, quote };
      const draft = drafts.current[modViewKey(value)];
      setText(draft?.text ?? ''); setFiles(draft?.files ?? []); setQuote(draft?.quote ?? null);
      if (sendRequest.current) modRequests.current.set(modViewKey(mod.current.current), sendRequest.current);
      sendRequest.current = modRequests.current.get(modViewKey(value)) ?? null;
    }
    mod.change(value);
  }
  function chooseMod(value?: import('../shared/mod').Mod) {
    const states=value?Object.fromEntries(Object.entries(readModStates(user.id)[value.id]??{}).filter(([id])=>value.config.instances.some(instance=>instance.id===id))):{};
    changeMod(value?{id:value.id,revision:value.revision,preferenceRevision:value.preferences.revision,view:value.preferences.view,states}:undefined);
    const url=new URL(location.href);
    if(url.searchParams.has('modPreview')){url.searchParams.delete('modPreview');history.replaceState(null,'',url.pathname+url.search+url.hash);}
    setPage('chat');setBrowser(null);setFullArtifact(null);setChatCollapsed(false);setShowRight(false);setShowSettings(false);setShowSchedules(false);
  }
  useEffect(()=>{const close=()=>{changeModRef.current(undefined);setPage('chat');setBrowser(null);setFullArtifact(null);setChatCollapsed(false);setShowRight(false);};window.addEventListener('pa:close-mods',close);return()=>window.removeEventListener('pa:close-mods',close);},[]);
  // Settings asks the assistant on the user's behalf instead of editing fields by hand.
  useEffect(() => {
    const ask = (event: Event) => { const prompt = (event as CustomEvent<string>).detail; setShowSettings(false); openChat(); setText(prompt); requestAnimationFrame(() => textarea.current?.focus()); };
    const appDraft = (event: Event) => {
      const detail = (event as CustomEvent<{ label?: string; content?: string }>).detail;
      const content = detail?.content?.trim();
      if (!content) return;
      const snippet = detail?.label ? `[${detail.label}] ${content}` : content;
      setShowSettings(false);
      openChat();
      setText(previous => previous.trim() ? `${previous.trimEnd()}\n\n${snippet}` : snippet);
      requestAnimationFrame(() => textarea.current?.focus());
    };
    window.addEventListener('pa:ask', ask);
    window.addEventListener('pa:mcp-app-draft', appDraft);
    return () => {
      window.removeEventListener('pa:ask', ask);
      window.removeEventListener('pa:mcp-app-draft', appDraft);
    };
  }, []);
  useEffect(() => {
    const saved = drafts.current[modViewKey(mod.current.current)];
    if (saved?.text || saved?.files.length) { setText(saved.text); setFiles(saved.files); setQuote(saved.quote); }
    else if(sendRequest.current){const pending=sendRequest.current.draft;setText(pending.content);setFiles(pending.attachments);setQuote(pending.quote);setError('上次消息投递未确认，草稿已恢复；重试会核对同一条请求。');}
  }, []);
  useEffect(() => {
    drafts.current[modViewKey(mod.selection)] = { text, files, quote };
    try { sessionStorage.setItem(draftKey, JSON.stringify(drafts.current)); localStorage.setItem(draftKey, JSON.stringify(drafts.current)); }
    catch { setError('输入草稿未保存，刷新前请先发送或复制内容。'); }
  }, [text, files, quote, draftKey, mod.selection?.id, mod.selection?.draftId]);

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
  const requestKey=`pa.modRequests.${user.id}${assistantId?`:${assistantId}`:''}`;
  const modRequests = useRef(new Map<string,PendingSend>());
  const requestsLoaded=useRef(false);
  if(!requestsLoaded.current){requestsLoaded.current=true;try{modRequests.current=new Map(JSON.parse(sessionStorage.getItem(requestKey)??localStorage.getItem(requestKey)??'[]'));}catch{/* A broken local snapshot must not block the main input. */}}
  const sendRequest=useRef<PendingSend|null>(modRequests.current.get(modViewKey(mod.selection))??null);
  function persistRequests(){try{const value=JSON.stringify([...modRequests.current]);sessionStorage.setItem(requestKey,value);localStorage.setItem(requestKey,value);}catch{setError('消息重试标识未保存，刷新前请先核对投递结果。');}}

  const changeModRef = useRef(changeMod); changeModRef.current = changeMod;
  useEffect(() => {
    let active = true;
    const open = async (event: Event) => {
      const source = (event as CustomEvent<import('../shared/mod').ModSource>).detail;
      try {
        const found = (await api.mods.query()).find(m => m.id === source.id && !m.archived);
        if (!active) return;
        if (!found) { setError('来源 Mod 已归档或不可访问，原消息仍保留。'); return; }
        const draft = source.draftId ? await api.modDraft.query({id:source.draftId}) : undefined;
        if (!active) return;
        let states: Record<string, unknown> = {};
        try { states = JSON.parse(localStorage.getItem(`pa.modViews.${user.id}`) || '{}')[source.draftId ?? source.id] ?? {}; } catch { /* Empty view is recoverable. */ }
        changeModRef.current({ id: found.id, revision: draft?.baseRevision ?? found.revision, ...(draft ? {draftId:draft.id} : {}), states }); setPage('chat');
      } catch (error) { if (active) setError((error as Error).message); }
    };
    window.addEventListener('pa:open-mod', open);
    return () => { active = false; window.removeEventListener('pa:open-mod', open); };
  }, [user.id]);

  useEffect(() => {
    if (mode === 'normal' && nearBottom.current) requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
  }, [panelOpen]);
  const data = snapshot.data;
  const notificationSequence = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!data || !desktop?.isWindows || !desktop.notifyNewMessage) return;
    const previous = notificationSequence.current;
    notificationSequence.current = Math.max(previous ?? 0, ...data.messages.map(message => message.sequence));
    // The first snapshot is history. Both SSE refreshes and reconnect polling
    // pass through this cursor, independently of the selected page or Mod.
    if (previous !== undefined && data.messages.some(message => message.sequence > previous && message.role === 'assistant')) {
      void desktop.notifyNewMessage().catch(() => undefined);
    }
  }, [data?.messages]);
  useLayoutEffect(() => {
    const el = textarea.current; if (!el) return;
    const resize = () => { const top = el.scrollTop; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 150)}px`; el.scrollTop = top; };
    resize(); const observer = new ResizeObserver(resize); observer.observe(el); return () => observer.disconnect();
  }, [text]);
  useEffect(() => () => { viewVersion.current++; uploadController.current?.abort(); }, []);
  useEffect(() => { if (optimistic && data?.messages.some(m => m.id === optimistic.id)) setOptimistic(null); }, [data, optimistic]);
  const selectedConversation = conversationId || assistantId || data?.conversations.find(c => c.role === 'main' || !c.role && !c.taskId)?.id || '';
  const selectedConversationRef = useRef(selectedConversation); selectedConversationRef.current = selectedConversation;
  const viewKey = mode === 'debug' ? `debug:${selectedConversation}` : mode;
  useLayoutEffect(() => {
    const el = scroll.current; if (!el || currentView.current === viewKey) return;
    el.scrollTop = positions.current.get(viewKey) ?? (mode === 'normal' ? el.scrollHeight : 0);
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110; currentView.current = viewKey;
  }, [viewKey, mode]);
  const currentConversation = data?.conversations.find(c => c.id === selectedConversation);
  const debug = useQuery({ queryKey: ['debug', selectedConversation], queryFn: () => api.debug.query({ conversationId: selectedConversation }), enabled: mode === 'debug' && !!selectedConversation });
  const mainConversationId = data?.conversations.find(c => c.role === 'main' || !c.role && !c.taskId)?.id;
  const previousMain = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!mainConversationId) return;
    const previous = previousMain.current;
    previousMain.current = mainConversationId;
    if (!previous || previous === mainConversationId) return;
    // A new persisted main is the reset boundary, whether learned through SSE,
    // the mutation response or snapshot polling. Never depend on one event.
    viewVersion.current++; uploadController.current?.abort(); setUploading(false); setUploadLabel('');
    if (inputFile.current) inputFile.current.value = '';
    setLoadingOlder(false); setLoadingDebugOlder(false); positions.current.clear();
    setConversationId(''); setSelectedTask(null); setSelectedWork(null); setOptimistic(null); setPreview(null); setFullArtifact(null); setBrowser(null); setQuote(null);
    setOlder([]); setDebugOlder([]); setFiles([]); setText(''); setError(''); setUnread(0);
    setHasOlder(true); setHasDebugOlder(true); lastSequence.current = 0; notificationSequence.current = undefined; sendRequest.current = null; modRequests.current.clear(); drafts.current = {};
    try { sessionStorage.removeItem(draftKey); localStorage.removeItem(draftKey); sessionStorage.removeItem(requestKey); localStorage.removeItem(requestKey); } catch { /* The reset remains usable without local storage. */ }
    client.removeQueries({ queryKey: ['question'] }); client.removeQueries({ queryKey: ['debug'] }); client.removeQueries({ queryKey: ['taskProgress'] }); client.removeQueries({ queryKey: ['workDebugEntries'] }); client.removeQueries({ queryKey: ['workToolDetail'] });
    client.removeQueries({ queryKey: ['schedules'] }); setShowSchedules(false);
    setConfirmReset(false); setResetError('');
    for (const key of ['channelEvents', 'artifacts', 'assistants']) void client.invalidateQueries({ queryKey: [key] });
    void client.invalidateQueries({ predicate: query => query.state.status === 'error' });
  }, [mainConversationId, client]);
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
          invalidate('snapshot'); invalidate('feishuBot'); return;
        }
        if (event.data.kind === 'organizations') { invalidate('organizations'); invalidate('organizationMembers'); invalidate('modPublications'); invalidate('organizationDatasets'); invalidate('modData'); }
        if (event.data.kind === 'mod-data') invalidate('modData');
        if (event.data.kind === 'mods') { invalidate('mods'); invalidate('modDrafts'); }
        if (event.data.kind === 'preferences') invalidate('uiPreferences');
        if (event.data.kind.startsWith('mcp-app:')) {
          window.dispatchEvent(new CustomEvent('pa:mcp-app-changed', { detail: event.data.kind.slice('mcp-app:'.length) }));
          return;
        }
        if (event.data.kind === 'rules') { invalidate('rules'); invalidate('connectorQuestionnaire'); invalidate('feishuForwarding'); }
        if (event.data.kind === 'feishu-bot') invalidate('feishuBot');
        if (event.data.kind === 'push') invalidate('pushTokens');
        if (event.data.kind === 'channel') invalidate('channelEvents');
        if (event.data.kind === 'state') { invalidate('assistants'); invalidate('snapshot'); invalidate('question'); invalidate('artifacts'); invalidate('workDetail'); invalidate('workDebugEntries'); invalidate('workToolDetail'); invalidate('scheduleExecution'); }
        if (event.data.kind === 'debug') { invalidate('debug'); invalidate('taskProgress'); invalidate('snapshot'); invalidate('workDetail'); invalidate('workDebugEntries'); invalidate('workToolDetail'); invalidate('scheduleExecution'); }
      },
      onConnectionStateChange: state => {
        setConnection(state.state);
        if (state.state === 'pending') void client.invalidateQueries({ predicate: query => query.state.status === 'error' });
      },
      onError: err => { setConnection('error'); if (err.data?.code === 'UNAUTHORIZED') void client.invalidateQueries({ queryKey: ['profile'] }); },
    });
    return () => { clearTimeout(timer); subscription.unsubscribe(); };
  }, [!!data, mainConversationId, client]);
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
    mutationFn: async (draft: SendDraft) => api.send.mutate({ page: draft.page, conversationId:draft.conversationId, mod: draft.mod, requestId: draft.requestId, content: draft.content, attachments: draft.attachments.map(file => file.id), replyTo: draft.quote?.id, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, device: await messageDevice(localDesktop.data?.device) }),
    onSuccess: async (_, draft) => {
      modRequests.current.delete(modViewKey(draft.mod)); persistRequests();
      if (sendRequest.current?.id === draft.requestId) sendRequest.current = null;
      await client.invalidateQueries({ queryKey: ['snapshot'] });
    },
    onError: (e, draft) => {
      if (e instanceof TRPCClientError && ['BAD_REQUEST','NOT_FOUND','FORBIDDEN'].includes(e.data?.code)) { modRequests.current.delete(modViewKey(draft.mod)); persistRequests(); if (sendRequest.current?.id === draft.requestId) sendRequest.current = null; }
      if (modViewKey(mod.current.current) !== modViewKey(draft.mod)) {
        drafts.current[modViewKey(draft.mod)] = { text: draft.content, files: draft.attachments, quote: draft.quote };
        try { sessionStorage.setItem(draftKey, JSON.stringify(drafts.current)); localStorage.setItem(draftKey, JSON.stringify(drafts.current)); } catch { /* Error remains visible below. */ }
        setError(`原工作界面的消息发送尚未确认，草稿已保留：${e.message}`);
        return;
      }
      if (sendRequest.current && sendRequest.current.id !== draft.requestId) return;
      setError(e.message);
      setText(draft.content); setFiles(draft.attachments); setQuote(draft.quote);
      setOptimistic(previous => previous ? { ...previous, delivery: 'pending' } : null);
    },
  });
  async function upload(selected: FileList | File[] | null) {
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
        const uploaded = await request<Attachment>(`/api/files${assistantId?`?conversationId=${encodeURIComponent(assistantId)}`:''}`, { method: 'POST', body, signal: controller.signal });
        if (version !== viewVersion.current || controller.signal.aborted) return;
        setFiles(previous => [...previous, uploaded]);
      }
    } catch (e) { if (version === viewVersion.current && !controller.signal.aborted) setError((e as Error).message); }
    finally { if (version === viewVersion.current) { setUploading(false); setUploadLabel(''); if (inputFile.current) inputFile.current.value = ''; } }
  }
  function submit() {
    if (!snapshot.data || reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)) return;
    const value = { conversationId:assistantId, mod: assistantId?undefined:mod.current.current, content: text, attachments: files.map(f => f.id), replyTo: quote?.id };
    if (sendRequest.current) {
      const previous = JSON.parse(sendRequest.current.payload) as typeof value;
      if (modViewKey(previous.mod) === modViewKey(value.mod) && JSON.stringify({ ...previous, mod: undefined }) === JSON.stringify({ ...value, mod: undefined })) value.mod = previous.mod;
    }
    const serialized = JSON.stringify(value);
    try {
      if (sendRequest.current?.payload !== serialized) sendRequest.current = { id: createRequestId(), payload: serialized, draft:{page:environment.getSnapshot().find(source=>source.id==='pa:page'&&source.action!=='remove')?.data?.page as SendDraft['page'],conversationId:assistantId,content:text,attachments:files,quote,mod:value.mod} };
    } catch { setError('无法准备消息，请刷新页面后重试。'); return; }
    nearBottom.current = true; setMode('normal');
    setOptimistic({ id: sendRequest.current!.id, sequence: (data?.messages.at(-1)?.sequence ?? 0) + 1, role: 'user', content: text, attachments: files, replyTo: quote?.id ?? null, createdAt: new Date().toISOString(), delivery: 'pending' });
    requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
    setText(''); setFiles([]); setQuote(null); setError('');
    textarea.current?.focus();
    modRequests.current.set(modViewKey(value.mod),sendRequest.current!);persistRequests();
    send.mutate({ page:sendRequest.current!.draft.page, conversationId:sendRequest.current!.draft.conversationId, requestId: sendRequest.current!.id, content: text, attachments: files, quote, mod: value.mod });
  }
  function openTask(task: Task) { setSelectedTask(task); }
  async function loadOlder() {
    const before = messages[0]?.sequence; if (!before || loadingOlder) return;
    const version = viewVersion.current; const anchor = scroll.current?.querySelector('.message-group'); const top = anchor?.getBoundingClientRect().top ?? 0;
    setLoadingOlder(true); setError('');
    try {
      const page = await api.history.query({ before,conversationId:assistantId }); if (version !== viewVersion.current) return;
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
  const olderScheduleIds = older.filter(message=>message.scheduleRun).map(message=>message.id);
  const scheduleHistoryKey = ['scheduleHistory',user.id,assistantId??'main',mainConversationId,olderScheduleIds];
  const scheduleHistory = useQuery({
    queryKey:scheduleHistoryKey,
    queryFn:async()=>{
      const records:UserMessage[]=[];
      // Bound each batch URL; only already loaded schedule records are read.
      for(let offset=0;offset<olderScheduleIds.length;offset+=100) records.push(...await api.schedules.records.query({ids:olderScheduleIds.slice(offset,offset+100)}));
      return records;
    },
    enabled:!assistantId&&!!mainConversationId&&olderScheduleIds.length>0,
    staleTime:Infinity,
  });
  useEffect(()=>{void client.invalidateQueries({queryKey:['scheduleHistory',user.id,assistantId??'main',mainConversationId]});},[snapshot.dataUpdatedAt,client,user.id,assistantId,mainConversationId]);
  // Identity/main and loaded ids are in the query key. A response for an old
  // workspace never writes back into the new workspace's local history.
  const scheduleRecords = new Map(scheduleHistory.data?.map(message=>[message.id,message]));
  const messages = mergeMessages(older.map(message=>scheduleRecords.get(message.id)??message), data, optimistic);
  const entries = [...new Map([...debugOlder, ...(debug.data ?? [])].map(e => [e.id, e])).values()].sort((a, b) => a.id - b.id);
  const events = channelEvents.data ?? [];
  const pendingEvents = events.filter(e => e.status === 'pending').length;
  const linked = new Set(data?.works.flatMap(w => w.taskIds) ?? []);
  const activityItems: (Task & { work?: WorkSummary })[] = [...(data?.works ?? []).map(w => ({ ...w, instruction: '', error: null, work: w })), ...(data?.tasks.filter(t => !linked.has(t.id)) ?? [])].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  const groups = new Map<string, (Task & { work?: WorkSummary })[]>();
  for (const task of activityItems) { const label = date(task.updatedAt); groups.set(label, [...(groups.get(label) ?? []), task]); }
  const activeTasks = data?.tasks.filter(t => ['queued', 'running', 'waiting'].includes(t.status)) ?? [];
  const main = data?.conversations.find(c => assistantId ? c.id===assistantId : c.role === 'main' || !c.role && !c.taskId);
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
  const navActive = (key: 'chat' | 'artifacts' | 'schedules' | 'settings') => activeNav === key || (key === 'artifacts' && activeNav === 'preview');
  const openArtifacts = () => { setPage('artifacts'); closeArtifact(); };
  const [, startScheduleTransition] = useTransition();
  const openSchedules = () => startScheduleTransition(() => setShowSchedules(true));
  const openSettings = () => setShowSettings(true);
  const localDevice = localDesktop.data?.device;
  const matchingComputers = (computers.data?.computers ?? []).filter(computer => computer.hostname === localDevice?.hostname && computer.os === localDevice?.os);
  const currentComputer = matchingComputers.length === 1 ? matchingComputers[0] : undefined;
  const computerReady = !computers.error && !localDesktop.error && localDesktop.data?.state === 'connected' && currentComputer?.online === true;
  const computerStatus = computerReady ? '已连接' : localDesktop.isPending ? '正在识别' : localDesktop.data?.state === 'connecting' ? '正在连接' : localDesktop.data?.state === 'connected' ? '正在确认连接' : '未连接';
  const agentDesktopReady = localDesktop.data?.agentDesktop?.state === 'available';
  const agentDesktopLabel = localDesktop.isPending ? '正在检查桌面工具' : !localDesktop.data?.agentDesktop ? '桌面工具状态未知' : agentDesktopReady ? '桌面工具已安装' : '桌面工具未安装';
  const agentDesktopStatus = localDesktop.data?.agentDesktop?.detail || (localDesktop.isPending ? '正在检查本机桌面工具…' : '客户端未提供桌面工具状态，请安装包含该工具的 Windows 测试包');
  const customLayout=modsOpen&&!!mod.selection&&page==='chat'&&(!fullArtifact||previewInLayout);
  const panelToolbar = !!fullArtifact&&!previewInLayout&&(!narrow||chatCollapsed) || browserOpen;
  const drawerTrigger = <button type="button" className={`chat-drawer-trigger ${customLayout?'inline':''}`} aria-label="聊天列表" aria-expanded={assistantsOpen} onClick={()=>setAssistantsOpen(true)}><Menu size={18}/><span>聊天</span></button>;
  const controls = <>{page === 'chat' && (!fullArtifact || !chatCollapsed || previewInLayout) && <div className="header-actions">{fullArtifact && narrow && <button type="button" aria-label="返回产物" onClick={() => setChatCollapsed(true)}><PanelRight size={19} /></button>}<ChatMenu mode={mode} onModeChange={setMode} pendingEvents={pendingEvents} baUrl={main?.baUrl} /><button className="mobile-activity" aria-expanded={showRight} aria-controls="activity-panel" aria-label="查看活动" onClick={() => setShowRight(v => !v)}><PanelRight size={19} /></button></div>}{!assistantId&&<ModSwitcher inline/>}</>;
  return <ModSwitchProvider currentId={mod.selection?.id} select={chooseMod}><LayoutProvider enabled={!!customLayout}><Suspense fallback={<div className="loading-screen" role="status">正在加载…</div>}><>
    {!panelToolbar && <div className={`platform-controls ${customLayout ? 'mod-header' : ''}`} data-theme={customLayout ? selectedMod?.config.theme : undefined}>{customLayout && <>{drawerTrigger}<LayoutMount name="mod-toolbar"/><LayoutMount name="mod-zoom"/></>}{controls}</div>}
    <div className={`workspace ${browserOpen ? 'browser-open' : panelOpen ? 'panel-open' : 'panel-closed'} ${page === 'chat' && data && !messages.length ? 'empty-chat' : ''} ${fullArtifact&&!previewInLayout ? 'artifact-open' : ''} ${modsOpen && page === 'chat' ? 'mods-open' : ''} ${customLayout?'custom-layout':''}`}>
    {page==='chat'&&!customLayout&&!browserOpen&&(!fullArtifact||!chatCollapsed)&&drawerTrigger}
    {page === 'chat' && (!fullArtifact||previewInLayout) && <LayoutSource name="status"><div className={`assistant-profile ${showRight ? 'docked' : 'floating'}`}><button className="assistant-profile-trigger" ref={activityToggle} aria-expanded={showRight} aria-label={showRight ? '收起活动面板' : '展开活动面板'} onClick={() => setShowRight(v => !v)}>
      <Avatar state={avatarState} /><h2>{main?.title||'我的助手'}</h2><div className="connection-label" role="status">{working ? <WorkingDots /> : <span className={reconnecting ? 'offline-dot' : 'online-dot'} />}<span className="assistant-action" title={statusText}>{showRight ? statusText : reconnecting ? '正在重新连接' : focused?.activity?.description || statusText}</span></div>
      {otherCount > 0 && <small>另有 {otherCount} 项任务进行中</small>}
      </button>{desktop && <span className={`computer-context ${computerReady ? 'ready' : 'not-ready'}`} title={`${localDesktop.data?.detail || '这是当前客户端所在的电脑；可在消息中说明要操作哪台已连接电脑'}；${agentDesktopStatus}`}><Monitor size={12} />当前电脑：{currentComputer?.label || localDevice?.hostname || '正在识别'} · {computerStatus} · {agentDesktopLabel}{!computerReady && <button type="button" onClick={() => { void desktop!.openSettings().catch(e => setError(e.message)); }}>连接设置</button>}</span>}
    </div></LayoutSource>}
    <LayoutSource name="navigation"><nav className="rail" aria-label="应用导航">
      {page !== 'chat' && <button className="brand-mark rail-brand" aria-label="返回聊天" onClick={openChat}><Avatar state={avatarState} /></button>}
      <div className="rail-main">
        <IconButton title="聊天" active={navActive('chat')} onClick={openChat}><MessageCircle size={22} /></IconButton>
        <IconButton title="生成内容" active={navActive('artifacts')} onClick={openArtifacts}><Shapes size={22} /></IconButton>
        <IconButton title="定时任务" active={navActive('schedules')} onClick={openSchedules}><Clock3 size={22} /></IconButton>
        {!!recentArtifacts.data?.items.length && <div className="rail-recent" role="group" aria-label="最近生成内容">{recentArtifacts.data.items.map(file => <RecentArtifact key={file.id} file={file} active={activeNav === 'preview' && fullArtifact?.id === file.id} onOpen={() => openArtifact(file)} />)}</div>}
        {recentArtifacts.isError && <button className="icon-button" title="重新加载最近生成内容" aria-label="重新加载最近生成内容" onClick={() => { void recentArtifacts.refetch(); }}><FileText size={20} /></button>}
      </div>
      <div className="rail-bottom"><DesktopUpdateButton status={localDesktop.data?.updates} /><IconButton title="设置" active={navActive('settings')} onClick={openSettings}><Settings size={22} /></IconButton>{!mobileNavigation && <AccountMenu user={user} />}</div>
    </nav></LayoutSource>
    <nav className="mobile-bottom-nav" aria-label="移动端应用导航">
      {mobileNavigation && <AccountMenu user={user} />}
      <button type="button" className={navActive('chat') ? 'active' : ''} aria-current={navActive('chat') ? 'page' : undefined} onClick={openChat}><MessageCircle aria-hidden="true" /><span>聊天</span></button>
      <button type="button" className={navActive('artifacts') ? 'active' : ''} aria-current={navActive('artifacts') ? 'page' : undefined} onClick={openArtifacts}><Shapes aria-hidden="true" /><span>生成内容</span></button>
      <button type="button" className={navActive('schedules') ? 'active' : ''} aria-current={navActive('schedules') ? 'page' : undefined} onClick={openSchedules}><Clock3 aria-hidden="true" /><span>定时任务</span></button>
      <button type="button" className={navActive('settings') ? 'active' : ''} aria-current={navActive('settings') ? 'page' : undefined} onClick={openSettings}><Settings aria-hidden="true" /><span>设置</span></button>
    </nav>
    <ResizablePanelGroup orientation="horizontal" className={`artifact-split ${resizingArtifact ? 'is-resizing' : ''}`} hidden={page !== 'chat'}>
    <ResizablePanel id="conversation" onResize={(size, _id, previous) => { if (fullArtifact && !narrow && previous) setChatCollapsed(size.asPercentage === 0); }} panelRef={chatPanel} defaultSize="38%" minSize={narrow ? '0%' : '320px'} collapsible collapsedSize="0%">
    <main hidden={page !== 'chat' || (!!fullArtifact && chatCollapsed&&!previewInLayout)} className="chat">
      {modEntryRequested&&page==='chat'&&(!fullArtifact||previewInLayout) && <ModFailureBoundary><Suspense fallback={<div className="mod-loading">正在加载工作界面…</div>}><ModWorkspace toolbarInHeader={customLayout} narrow={narrow} owner={user.id} selection={mod.selection} onChange={changeMod} host={name=>name==='preview'?(fullArtifact?<FilePreview file={fullArtifact} side onClose={closeArtifact}/>:<div className="layout-host-preview">从文件面板或对话中打开一份文件，在这里查看。</div>):name==='browser'?(browser?<BrowserPanel browser={browser} onClose={()=>setBrowser(null)}/>:<div className="layout-host-preview">助手打开的浏览器会显示在这里。</div>):name==='schedules'?<Schedules onArrange={text=>setText(text)}/>:name==='files'?<Artifacts hidden={false} onOpen={openArtifact}/>:null} /></Suspense></ModFailureBoundary>}
      {mod.saveError && <p role="alert" className="error">{mod.saveError}</p>}
      <LayoutSource name="messages"><div className="conversation" ref={scroll} onScroll={() => { const el = scroll.current!; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110; positions.current.set(currentView.current, el.scrollTop); }}>
        {data?.conversations.filter(c => c.configurationError).map(c => <div className="error" role="alert" key={c.id}><p>{c.taskId ? `${c.title}：` : ''}{mode === 'debug' ? c.configurationError : '助手无法处理新消息。消息已保留，请联系管理员处理。'}</p></div>)}
        {data?.conversations.filter(c => c.preparationError).map(c => <div className="error" role="alert" key={`preparation-${c.id}`}><p>{c.title}：{c.preparationError}</p></div>)}
        {data?.conversations.filter(c => c.deliveryError).map(c => <div className="error" role="alert" key={`delivery-${c.id}`}><p>{c.title}：{c.deliveryError}</p><button disabled={cancelPendingDelivery.isPending} onClick={() => cancelPendingDelivery.mutate({ conversationId: c.id, commandId: c.deliveryCommandId! })}>{cancelPendingDelivery.isPending ? '正在确认取消…' : '取消未开始的输入'}</button>{cancelPendingDelivery.isError && <p>{cancelPendingDelivery.error.message}</p>}</div>)}
        {snapshot.isPending ? <div className="empty"><LoaderCircle className="spin" size={24} /><p>正在加载消息</p></div> : snapshot.error && !data && mode === 'normal' ? <div className="empty"><p>{describeError('消息加载失败', snapshot.error)}</p><button disabled={snapshot.isFetching} onClick={() => { void snapshot.refetch(); }}>{snapshot.isFetching ? '正在加载…' : '重新加载'}</button></div> : mode === 'normal' ? <div className="message-list">{snapshot.error && <RefreshWarning pending={snapshot.isFetching} onRetry={() => { void snapshot.refetch(); }}>{describeError('消息暂未更新，已保留当前内容', snapshot.error)}</RefreshWarning>}
          {!!messages.length && hasOlder && (older.length || (data?.messages.length ?? 0) === 100) && <button className="load-older" disabled={loadingOlder} onClick={() => { void loadOlder(); }}>{loadingOlder ? '加载中' : '查看更早消息'}</button>}
          {!messages.length && <div className="empty conversation-empty"><h2>我能帮你做什么？</h2><p>{desktop?.isWindows ? '可以说“打开计算器”或“查看当前窗口”。想结束操作时，发送“停下”。' : '交代任务、补充想法，或发一份文件。也可以说：“为市场团队做一个活动预算的工作界面。”'}</p></div>}
          {messages.map((message, i) => {
            if (message.scheduleRun) return <div key={message.id} id={`message-${message.id}`} className="message-group assistant"><Suspense fallback={<div className="schedule-run-row">正在加载执行记录…</div>}><ScheduleRunRow card={message.scheduleRun} onArrange={text=>{openChat();setText(text);textarea.current?.focus();}} onPreview={openArtifact}/></Suspense></div>;
            if (message.connector) return <div key={message.id} id={`message-${message.id}`} className="message-group assistant"><ConnectorAuthorizationCard messageId={message.id} card={message.connector} /></div>;
            if (message.browser) return <div key={message.id} id={`message-${message.id}`} tabIndex={-1} className="message-group assistant">
              {(i === 0 || date(messages[i - 1].createdAt) !== date(message.createdAt)) && <div className="time-divider">{date(message.createdAt)}</div>}
              <BrowserCard browser={message.browser} onOpen={() => { setFullArtifact(null); setShowRight(false); setBrowser(message.browser!); }} />
            </div>;
            const images = message.attachments.filter(file => previewKind(file) === 'image');
            const documents = message.attachments.filter(file => previewKind(file) !== 'image');
            const quotedMessage = message.replyTo ? messages.find(m => m.id === message.replyTo) : undefined;
            const actions = <div className="message-actions">{message.role === 'assistant' && <>
              <button title="引用回复" aria-label="引用回复" disabled={send.isPending} onClick={() => { setQuote(message); textarea.current?.focus(); }}><Reply size={18} /></button>
              {message.content && <button title={copiedMessage === message.id ? '已复制' : '复制消息'} aria-label={copiedMessage === message.id ? '已复制' : '复制消息'} onClick={() => { void copyMessage(message); }}>{copiedMessage === message.id ? <Check size={18} /> : <Copy size={18} />}</button>}
            </>}</div>;
            return <div key={message.id} id={`message-${message.id}`} tabIndex={-1} className={`message-group ${message.role}`} data-delivery={message.delivery}>
              {(i === 0 || date(messages[i - 1].createdAt) !== date(message.createdAt)) && <div className="time-divider">{date(message.createdAt)}</div>}
              {message.sourceMod && <button type="button" className="message-mod-source" onClick={() => window.dispatchEvent(new CustomEvent('pa:open-mod', { detail: message.sourceMod }))}>来自 {message.sourceMod.name}</button>}
              {message.feishuSource && <div className="message-operation-target" title={`飞书消息：${message.feishuSource.chatId} / ${message.feishuSource.senderId}`}>来自飞书 · {message.feishuSource.chatName} · {message.feishuSource.senderName}</div>}
              {message.role === 'user' && message.operationTarget && <div className="message-operation-target" title={`本条消息的操作位置：${message.operationTarget.label}`}><Monitor size={11} aria-hidden="true" />{message.operationTarget.label}</div>}
              {images.map(file => <article className={`message message-image ${message.role}`} key={file.id}><button type="button" className="chat-image" aria-label={`查看大图 ${file.name}`} onClick={() => openArtifact(file)}><AttachmentImage file={file} onLoad={() => { if (nearBottom.current) scroll.current?.scrollTo({ top: scroll.current.scrollHeight }); }} /></button>{actions}</article>)}
              {message.askUserQuestion ? <article className={`message ask-user-question-message ${message.role}`}><Suspense fallback={<div className="question-loading" role="status"><LoaderCircle className="spin" size={17} /><span>正在加载问题…</span></div>}><AskUserQuestionCard getInterface={() => ({ mod: mod.current.current })} messageId={message.id} question={message.askUserQuestion} /></Suspense>{actions}</article> : message.card ? <article className={`message chat-card-message ${message.role}`}><MessageCard messageId={message.id} card={message.card} onOpenFile={openArtifact}>
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </MessageCard>{actions}</article> : message.confirmation ? <article className={`message confirmation-message ${message.role}`}><ConfirmationCard messageId={message.id} confirmation={message.confirmation}>
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </ConfirmationCard>{actions}</article> : (message.content || message.replyTo) && <article className={`message ${message.role}`}><div className="message-bubble">
                {message.replyTo && <button className="quoted-message" onClick={() => locateQuote(message.replyTo!)}>↩ {(quotedMessage?.askUserQuestion?.questions[0]?.question || quotedMessage?.content || quotedMessage?.confirmation?.title)?.slice(0, 80) || '引用的消息'}</button>}
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </div>{actions}</article>}
              {message.mcpApp && <article className={`message mcp-app-message ${message.role}`}>
                <McpAppView card={message.mcpApp} />
                {!message.card && !message.content && !message.askUserQuestion && !message.confirmation && actions}
              </article>}
              {documents.map(file => <article className={`message message-file ${message.role}`} key={file.id}><button className="attachment" onClick={() => openArtifact(file)}><div className="file-badge">{file.name.split('.').pop()?.slice(0, 5).toUpperCase() || 'FILE'}</div><div><strong title={file.name}>{file.name}</strong><small>{formatSize(file.size)} · 点击预览</small></div><ArrowUpRight size={17} /></button>{actions}</article>)}
              {message.role === 'user' && <div className="delivery-status" role="status">{message.delivery !== 'sent' && <>{message.delivery !== 'failed' && <LoaderCircle className="spin" size={11} />}{message.deliveryError ?? (message.delivery === 'pending' ? '发送中' : '发送未完成')}</>}</div>}
            </div>;
          })}
          {showThinking && <div className="thinking-indicator" role="status" aria-label="助手正在处理当前消息"><WorkingDots /></div>}
        </div> : mode === 'debug' ? <div className="debug-list"><div className="debug-tabs">{data?.conversations.map(c => <button key={c.id} className={selectedConversation === c.id ? 'selected' : ''} onClick={() => setConversationId(c.id)}>{c.title}</button>)}</div><div className="debug-caption"><span>执行记录 · 只读</span>{developerMode && currentConversation?.baUrl && <a href={currentConversation.baUrl} target="_blank" rel="noopener noreferrer">在 BA 中查看 ↗</a>}</div>{debug.error && debug.data && <RefreshWarning pending={debug.isFetching} onRetry={() => { void debug.refetch(); }}>{describeError('执行记录暂未更新，已保留当前内容', debug.error)}</RefreshWarning>}{(error || snapshot.error) && <div className="error trace" role="alert">{error || snapshot.error?.message}</div>}{data?.conversations.find(c => c.id === selectedConversation)?.error && <div className="error trace">{data.conversations.find(c => c.id === selectedConversation)!.error}</div>}{hasDebugOlder && entries.length >= 100 && <button className="load-older" disabled={loadingDebugOlder} onClick={() => { void loadDebugOlder(); }}>{loadingDebugOlder ? '正在加载…' : '查看更早记录'}</button>}{debug.isPending ? <p className="muted">正在加载</p> : debug.error && !debug.data ? <div className="empty"><p className="error">{describeError('记录加载失败', debug.error)}</p><button disabled={debug.isFetching} onClick={() => { void debug.refetch(); }}>{debug.isFetching ? '正在加载…' : '重新加载'}</button></div> : !entries.length ? <div className="empty"><p>收到任务后，执行记录会显示在这里。</p></div> : entries.map(entry => <div className="trace" key={entry.id}><div className="trace-header"><strong>{DEBUG_LABELS[entry.kind] ?? entry.kind}</strong><time>{time(entry.createdAt)}</time></div><pre>{JSON.stringify(entry.data, null, 2)}</pre></div>)}</div> : mode === 'events' ? <div className="event-list"><EventSubscriptions /><div className="debug-caption"><span>外部推送 · 只读</span><span className="muted">共 {events.length} 条{pendingEvents ? ` · ${pendingEvents} 条待处理` : ''}</span></div>{channelEvents.isPending ? <p className="muted">正在加载</p> : channelEvents.error ? <p className="error">{describeError('记录加载失败，请重试', channelEvents.error)}</p> : !events.length ? <div className="empty"><p>外部推送的事件会显示在这里。</p></div> : events.map(event => <article className="event-row" key={event.id}><div className="event-head"><span className={`event-status ${event.status}`}>{CHANNEL_STATUS_LABELS[event.status] ?? event.status}</span>{!event.pushSource && <span className={`channel-badge ${event.chatType === 'group' ? 'group' : ''}`}>{event.chatType === 'group' ? '群聊' : '私聊'}</span>}<strong className="event-chat" title={event.chatId}>{event.pushSource ?? event.title}</strong><span className="event-platform">{event.pushSource ? `${event.pushSource} · ${event.messageId}` : event.platform}</span><time className="event-time">{time(event.createdAt)}</time></div><div className="event-body">{event.content ? <p className="event-content">{event.content}</p> : <p className="muted">（无正文）</p>}{event.mentionsMe && <span className="event-mention">@ 我</span>}{event.reason && <span className="event-reason" title="路由判定">{event.reason}</span>}</div><div className="event-foot"><span title={event.senderId || undefined}>{event.pushSource ? '外部推送' : event.senderName || event.senderId || '未知发送者'}</span><code title={event.eventUid}>{event.pushSource ? event.messageId : event.eventUid}</code></div></article>)}</div> : null}
      </div>
      <div className="message-jump-dock">{unread > 0 && mode === 'normal' && <button className="unread" aria-label={`下方还有 ${unread} 条消息，跳到最新消息`} onClick={() => { nearBottom.current = true; scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: motion() }); }}>{unread}条消息 <ChevronDown size={14} /></button>}</div>
      </LayoutSource><LayoutSource name="input"><div className="composer-wrap">{error && mode === 'normal' && <p className="composer-error error" role="alert">{error}</p>}{!!files.length && <div className="pending-files">{files.map(file => <div key={file.id} className={file.mime.startsWith('image/') ? 'pending-image-card' : 'pending-file-card'}>{file.mime.startsWith('image/') ? <button type="button" className="pending-image" aria-label={`预览 ${file.name}`} onClick={() => setPreview(file)}><AttachmentImage file={file} /></button> : <FileText size={14} />}{!file.mime.startsWith('image/') && <span title={file.name}>{file.name}</span>}<button type="button" className="pending-remove" aria-label={`移除 ${file.name}`} title="移除附件" onClick={() => { setFiles(previous => previous.filter(f => f.id !== file.id)); textarea.current?.focus(); }} disabled={send.isPending}><X size={13} /></button></div>)}</div>}
        <div className="composer">{quote && <div className="composer-quote"><div><span className="quote-author">正在回复我的助手</span><p>{quote.askUserQuestion?.questions[0]?.question || quote.content || quote.confirmation?.title || '附件消息'}</p></div><button aria-label="取消引用" title="取消引用" disabled={send.isPending} onClick={() => { setQuote(null); textarea.current?.focus(); }}><X size={16} /></button></div>}<input type="file" ref={inputFile} multiple hidden onChange={e => { void upload(e.target.files); }} /><button className="attach-button" aria-label="添加附件" disabled={!data || reset.isPending || uploading || send.isPending} onClick={() => inputFile.current?.click()}>{uploading ? <LoaderCircle className="spin" size={20} /> : <Plus size={22} />}</button><textarea ref={textarea} value={text} rows={1} maxLength={64000} enterKeyHint={touch ? 'enter' : 'send'} disabled={!data || reset.isPending} readOnly={send.isPending} aria-busy={send.isPending} placeholder={quote?.askUserQuestion ? '回复这个问题，也可以选择上方选项' : assistantId?`发消息给${main?.title||'助理'}`:'消息'} aria-label="给助手发消息" onPaste={e => {
          const images = Array.from(e.clipboardData.items).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => file !== null);
          if (!images.length) return;
          if (send.isPending || reset.isPending || !data) { e.preventDefault(); return; }
          if (uploading) { e.preventDefault(); setError('图片正在上传，请稍后再粘贴'); return; }
          if (!e.clipboardData.getData('text/plain')) e.preventDefault();
          void upload(images);
        }} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Escape' && quote && !send.isPending) { e.preventDefault(); setQuote(null); } if (e.key === 'Enter' && !touch && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); submit(); } }} /><button className="send-button" aria-label="发送" disabled={!data || reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)} onClick={submit}>{send.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={19} />}</button></div>
        <div className="composer-note" role="status" title={uploadLabel}>{uploading ? uploadLabel : connection === 'connecting' ? '正在连接…' : connection === 'error' ? '连接中断，正在重连…' : mode === 'debug' ? `输入仍发送给${assistantId ? main?.title || '助理' : '主助手'}` : ''}</div>
      </div></LayoutSource>
    </main>
    </ResizablePanel>
    <ResizableSeparator className="artifact-split-handle" aria-label="调整对话与产物宽度" hidden={!fullArtifact || chatCollapsed || narrow||previewInLayout} onDraggingChange={setResizingArtifact} />
    <ResizablePanel id="artifact" panelRef={artifactPanel} defaultSize="62%" minSize={narrow ? '0%' : '320px'} collapsible collapsedSize="0%">
      {fullArtifact&&!previewInLayout && <FilePreview key={fullArtifact.id} file={fullArtifact} side toolbar={panelToolbar ? controls : undefined} chatCollapsed={chatCollapsed} onToggleChat={() => setChatCollapsed(value => !value)} onClose={closeArtifact} />}
    </ResizablePanel>
    </ResizablePanelGroup>
    {page === 'artifacts' && <Suspense fallback={<div className="empty"><LoaderCircle className="spin" size={24} /><p>正在加载生成内容</p></div>}><Artifacts hidden={!!fullArtifact} onOpen={openArtifact} /></Suspense>}
    {(panelOpen||customLayout) && <LayoutSource name="activity"><aside id="activity-panel" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeActivity(); } }} aria-label="活动" className="right-panel open"><button ref={activityClose} className="panel-close" aria-label="关闭活动面板" onClick={closeActivity}><X size={18} /></button><div className="activity-list"><div className="activity-heading">活动<span>{activityItems.filter(t => ['queued','running','waiting'].includes(t.status)).length} 项进行中</span></div>{data?.conversations.some(c => c.status === 'running' && c.activity?.detail) && <section className="activity-live" aria-label="进行中"><h3 className="activity-day">进行中</h3>{data.conversations.filter(c => c.status === 'running' && c.activity?.detail).map(c => <div className="activity-row" key={c.id}><div className="activity-icon" aria-label="进行中"><WorkingDots /></div><div><strong>{c.taskId || c.role === 'assistant' ? c.title : '主助手'}</strong><p title={c.activity!.detail}>{c.taskId ? '子智能体 · ' : ''}{c.activity!.detail}</p></div></div>)}</section>}{!activityItems.length && <div className="activity-empty">任务进展会留在这里。</div>}{[...groups].map(([day, tasks]) => <section key={day}><h3 className="activity-day">{day}</h3>{tasks.map(task => {
      const conversation = activityConversation(task, data?.conversations ?? []);
      const activity = conversation?.activity;
      const description = conversation?.lastToolDescription || TASK_LABELS[task.status];
      const running = task.status === 'running' && !reconnecting && activity?.phase !== 'reconnecting';
      return <button className={`activity activity-row ${selectedTask?.id === task.id || selectedWork?.id === task.id ? 'selected' : ''}`} key={task.id} onClick={() => task.work ? setSelectedWork(task.work) : openTask(task)}><div className="activity-icon" aria-label={TASK_LABELS[task.status]} title={TASK_LABELS[task.status]}>{running ? <WorkingDots /> : task.status === 'succeeded' ? <Check size={17} /> : ['stopped', 'failed'].includes(task.status) ? <CircleDot size={16} /> : <Clock3 size={17} />}</div><div><strong className={task.work?.titlePending ? 'activity-title-pending' : undefined} title={task.work?.titlePending ? '正在整理标题' : task.title} aria-label={task.work?.titlePending ? `${task.title}，正在整理标题` : undefined}>{task.title}</strong><p title={description}>{description}</p>{task.work?.sourceMod && <p>来自 {task.work.sourceMod.name}</p>}{!!task.work?.taskIds.length && <p>已委派 {task.work.taskIds.length} 项任务</p>}<time dateTime={task.updatedAt} title={new Date(task.updatedAt).toLocaleString('zh-CN')}>{time(task.updatedAt)}</time></div></button>;
    })}</section>)}<div className="right-footer">一个会话，持续跟进。</div></div></aside></LayoutSource>}
    {browserOpen && <BrowserPanel key={browser!.conversationId} browser={browser!} toolbar={controls} onClose={() => setBrowser(null)} />}
    {showSchedules && <Modal title="定时任务" wide onClose={()=>setShowSchedules(false)}><Schedules onArrange={text=>{setShowSchedules(false);setText(text);}} /></Modal>}
    <Assistants userId={user.id} currentId={assistantId} onSelect={onSelectAssistant} open={assistantsOpen} onClose={()=>setAssistantsOpen(false)}/>
    {showSettings && <Modal title="设置" wide className="settings-dialog" onClose={() => setShowSettings(false)}><SettingsPanel accountId={user.id} accountName={user.name} onError={setError} onReset={() => { setShowSettings(false); setResetError(''); setConfirmReset(true); }} onLogout={() => loggingOut.mutate()} logoutBusy={loggingOut.isPending} logoutError={loggingOut.error?.message} isAdmin={user.isAdmin} resetBusy={!!assistantId || loggingOut.isPending || send.isPending || uploading || !main} /></Modal>}
    {confirmReset && <Modal title="重置助手？" dismissible={!reset.isPending} onClose={() => { if (!reset.isPending) setConfirmReset(false); }}><p className="reset-description">将清空主会话与所有助理的消息、附件、目标、任务、定时安排及全部执行记录，停止当前任务和后续定时触发，并重新开始对话。此操作无法撤销。</p>{resetError && <p className="error" role="alert">{resetError}</p>}<div className="reset-actions"><button className="secondary-button" data-autofocus disabled={reset.isPending} onClick={() => setConfirmReset(false)}>取消</button><button className="danger-button" disabled={reset.isPending} onClick={() => reset.mutate()}>{reset.isPending ? <><LoaderCircle className="spin" size={14} />正在重置</> : '确认重置'}</button></div></Modal>}
    {preview && <FilePreview key={preview.id} file={preview} onClose={() => setPreview(null)} />}
    {selectedWork && <WorkProgress key={selectedWork.id} conversations={data?.conversations ?? []} work={data?.works.find(w => w.id === selectedWork.id) ?? selectedWork} onClose={() => setSelectedWork(null)} onPreview={openArtifact} />}
    {selectedTask && <TaskProgress task={data?.tasks.find(t => t.id === selectedTask.id) ?? selectedTask} baUrl={data?.conversations.find(c => c.taskId === selectedTask.id)?.baUrl} onClose={() => setSelectedTask(null)} />}
    </div>
  </></Suspense></LayoutProvider></ModSwitchProvider>;
}

function WorkingDots() { return <span className="working-dots" aria-hidden="true"><i /><i /><i /></span>; }

type SelectedWorkStep = { kind: 'tool'; step: WorkStep } | { kind: 'task'; task: Task };

function WorkProgress({ work, conversations, onClose, onPreview }: { work: WorkSummary; conversations: Conversation[]; onClose: () => void; onPreview: (file: Attachment) => void }) {
  const [selected, setSelected] = useState<SelectedWorkStep | null>(null);
  const detail = useQuery({ queryKey: ['workDetail', work.id], queryFn: () => api.workDetail.query({ id: work.id }) });
  const finished = !['queued', 'running', 'waiting', 'stopping'].includes(detail.data?.status ?? work.status);
  const steps = (taskId: string | null) => <ol className="task-progress-list">{taskId === null && <li className="work-boundary"><span className="task-progress-icon"><CircleDot size={15} /></span><span>开始</span></li>}{detail.data?.steps.filter(step => step.taskId === taskId && step.toolName !== 'mcp_personal-assistant__send_user_message').map(step => <li key={step.id}><button type="button" className="work-step-button" aria-pressed={selected?.kind === 'tool' && selected.step.id === step.id} onClick={() => setSelected({ kind: 'tool', step })}><span className="task-progress-icon">{step.completed ? <Check size={15} /> : <WorkingDots />}</span><span>{step.description}</span></button></li>)}{taskId === null && finished && <li className="work-boundary"><span className="task-progress-icon"><Check size={15} /></span><span>结束 · {TASK_LABELS[detail.data?.status ?? work.status]}</span></li>}</ol>;
  return <Modal title={work.title} onClose={onClose} className="work-progress-modal" titleAction={<span className="task-progress-status">{TASK_LABELS[detail.data?.status ?? work.status]}</span>}>
    {work.sourceMod && <button type="button" className="message-mod-source" onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('pa:open-mod',{detail:work.sourceMod})); }}>返回来源：{work.sourceMod.name}</button>}
    {detail.isPending ? <p role="status" className="muted">正在加载…</p> : detail.error ? <div className="empty"><p>{describeError('活动详情加载失败', detail.error)}</p><button onClick={() => void detail.refetch()}>重试</button></div> : detail.data && <div className="work-progress-grid">
      <section className="work-steps" aria-label="工作步骤"><p className="muted">{conversations.find(c => c.role === 'assistant')?.title || '主助手'}</p>{steps(null)}
        {detail.data.tasks.map((task, index) => <section key={task.id} className="work-subagent"><h4>子智能体 {String(index + 1).padStart(2, '0')}</h4><strong>{task.title}</strong><output className="work-subagent-progress">{activityConversation(task, conversations)?.lastToolDescription || TASK_LABELS[task.status]}</output><button type="button" className="work-step-button work-task-button" aria-pressed={selected?.kind === 'task' && selected.task.id === task.id} onClick={() => setSelected({ kind: 'task', task })}>查看任务</button>{steps(task.id)}</section>)}
      </section>
      <section className="work-result" aria-label="工作详情">{selected ? <><button type="button" className="work-source" onClick={() => setSelected(null)}>← 返回成果与说明</button>{selected.kind === 'task' ? <><h3>{selected.task.title}</h3><section className="markdown"><Markdown>{selected.task.instruction}</Markdown></section></> : <WorkToolDetails key={selected.step.id} activityId={work.id} step={selected.step} />}</> : <><h3>成果与说明</h3>{detail.data.files.length > 0 && <div className="work-files">{detail.data.files.map(file => <button key={file.id} onClick={() => onPreview(file)}><FileText size={22} /><span><strong>{file.name}</strong><small>{formatSize(file.size)} · 点击预览</small></span><ArrowUpRight size={15} /></button>)}</div>}<div className="markdown"><Markdown>{detail.data.markdown || '结果会在本次执行结束后显示。'}</Markdown></div></>}</section>
    </div>}
  </Modal>;
}

function TaskProgress({ task, baUrl, onClose }: { task: Task; baUrl?: string | null; onClose: () => void }) {
 const { enabled: developerMode } = useDeveloperMode();
  return <Modal title={task.title} onClose={onClose} className="task-progress-modal" titleAction={developerMode && baUrl && <a className="task-ba-link" href={baUrl} target="_blank" rel="noopener noreferrer" aria-label="在 BA 中打开原始会话" title="在 BA 中打开原始会话"><ArrowUpRight size={17} /></a>}><div className="task-progress-status">{TASK_LABELS[task.status]}</div>
    <div className="task-progress-body"><TaskProgressSteps task={task} /></div>
  </Modal>;
}

function TaskProgressSteps({ task, selectedId, onSelect }: { task: Task; selectedId?: string; onSelect?: (step: { id: string; description: string }) => void }) {
  const progress = useQuery({ queryKey: ['taskProgress', task.id], queryFn: () => api.taskProgress.query({ taskId: task.id }) });
  return <>{progress.isPending ? <div className="empty" role="status"><LoaderCircle className="spin" size={20} /><p>正在加载进度…</p></div> : progress.error ? <div className="empty"><p>{describeError('进度加载失败', progress.error)}</p><button disabled={progress.isFetching} onClick={() => { void progress.refetch(); }}>{progress.isFetching ? '正在加载…' : '重新加载'}</button></div> : !progress.data.length ? <p className="muted">暂无工具调用进度</p> : <ol className="task-progress-list">{progress.data.map(step => <li key={step.id}>{onSelect ? <button className="work-step-button" aria-pressed={selectedId === step.id} onClick={() => onSelect(step)}><span className="task-progress-icon" aria-label={step.completed ? '调用结束' : '执行中'}>{step.completed ? <Check size={15} /> : <WorkingDots />}</span><span>{step.description}</span></button> : <><span className="task-progress-icon" aria-label={step.completed ? '调用结束' : '执行中'}>{step.completed ? <Check size={15} /> : <WorkingDots />}</span><p>{step.description}</p></>}</li>)}</ol>}</>;
}

function WorkToolDetails({ activityId, step }: { activityId: string; step: WorkStep }) {
  const call = useQuery({ queryKey: ['workToolDetail', activityId, step.id], queryFn: () => api.workToolDetail.query({ activityId, stepId: step.id }) });
  const args = call.data?.arguments;
  const instruction = args && typeof args === 'object' && 'instruction' in args && typeof args.instruction === 'string' ? args.instruction : null;
  const delegated = /(?:^|__)(delegate_task|append_task)$/.test(call.data?.name ?? '');
  return <div className="work-tool-details"><h3>{step.description}</h3>
    {call.isPending ? <p role="status">正在加载调用详情…</p> : call.error ? <div><p>{describeError('调用详情加载失败', call.error)}</p><button type="button" onClick={() => void call.refetch()}>重试</button></div> : delegated && instruction ? <section className="markdown"><Markdown>{instruction}</Markdown></section> : <Suspense fallback={<p role="status">正在加载工具详情…</p>}>{call.data && <BuiltinToolDetails detail={{ ...call.data, arguments: call.data.arguments }} id={step.toolId} />}</Suspense>}
  </div>;
}

const DEBUG_LABELS: Record<string, string> = { user: '用户输入', assistant: '智能体输出', tool: '工具结果', error: '运行错误', delegated: '任务委派', appended: '追加指令', stopped: '任务已停止', published_message: '发布用户消息', connection_error: '连接信息' };
function formatSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }
