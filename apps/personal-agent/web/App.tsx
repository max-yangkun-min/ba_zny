import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageCircle, Settings, ArrowUp, Plus, X, FileText, ArrowUpRight, Download, Check, Clock3, ChevronDown, LoaderCircle, Reply, PanelRight, CircleDot } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, login, request } from './api';
import { Avatar, type AvatarState } from './Avatar';
import { ModelSettings } from './ModelSettings';
import { TASK_LABELS, type Attachment, type DebugEntry, type Profile, type Task, type UserMessage } from '../shared/types';

type SendDraft = { requestId: string; content: string; attachments: Attachment[]; quote: UserMessage | null };

const date = (value: string) => new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const time = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const Markdown = ({ children }: { children: string }) => <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer">{children}</a> }}>{children}</ReactMarkdown>;
function IconButton({ title, children, onClick, active }: { title: string; children: ReactNode; onClick: () => void; active?: boolean }) { return <button className={`icon-button ${active ? 'active' : ''}`} title={title} aria-label={title} onClick={onClick}>{children}</button>; }

export function App() {
  const client = useQueryClient();
  const profile = useQuery({ queryKey: ['profile'], queryFn: () => request<{ user: Profile | null }>('/api/auth/me'), retry: false });
  const user = profile.data?.user;
  const [loginError, setLoginError] = useState('');
  const logging = useMutation({ mutationFn: login, onSuccess: () => { setLoginError(''); void client.invalidateQueries({ queryKey: ['profile'] }); }, onError: e => setLoginError(e.message) });
  if (profile.isPending) return <div className="loading-screen"><LoaderCircle className="spin" /><span>正在连接</span></div>;
  if (!user) return <div className="login-screen"><div className="login-panel"><Avatar /><div className="login-eyebrow">你的个人助手</div><h1>交代一件事，<br />接着做你的事。</h1><p>消息、任务进展和文件，都会留在这里。</p><button className="login-button" disabled={logging.isPending} onClick={() => logging.mutate()}>{logging.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUpRight size={17} />}{logging.isPending ? '等待登录' : '登录并开始'}</button>{(loginError || profile.error) && <p className="error" role="alert">{loginError || '连接未完成，请刷新重试'}</p>}<small>使用 Blade 账号登录</small></div></div>;
  return <Workspace key={user.id} user={user} />;
}

function Workspace({ user }: { user: Profile }) {
  const client = useQueryClient();
  const snapshot = useQuery({ queryKey: ['snapshot'], queryFn: () => api.snapshot.query() });
  const [mode, setMode] = useState<'normal' | 'debug'>('normal');
  const [connection, setConnection] = useState('connecting');
  const [conversationId, setConversationId] = useState('');
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [showRight, setShowRight] = useState(() => window.innerWidth > 960);
  const [optimistic, setOptimistic] = useState<UserMessage | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState('');
  const reset = useMutation({ mutationFn: () => api.reset.mutate({ conversationId: snapshot.data!.conversations.find(c => !c.taskId)!.id }), onSuccess: () => setConfirmReset(false), onError: e => setResetError(e.message) });
  const [preview, setPreview] = useState<Attachment | null>(null);
  const [quote, setQuote] = useState<UserMessage | null>(null);
  const [older, setOlder] = useState<UserMessage[]>([]);
  const [debugOlder, setDebugOlder] = useState<DebugEntry[]>([]);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Attachment[]>([]);
  const [error, setError] = useState('');
  const [unread, setUnread] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [hasOlder, setHasOlder] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasDebugOlder, setHasDebugOlder] = useState(true);
  const inputFile = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const lastSequence = useRef(0);
  const sendRequest = useRef<{ id: string; payload: string } | null>(null);
  useEffect(() => {
    if (nearBottom.current) requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
  }, [showRight]);
  const data = snapshot.data;
  useEffect(() => {
    const el = textarea.current;
    if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 150)}px`; }
  }, [text]);
  useEffect(() => { if (optimistic && data?.messages.some(m => m.id === optimistic.id)) setOptimistic(null); }, [data, optimistic]);
  const selectedConversation = conversationId || data?.conversations.find(c => !c.taskId)?.id || '';
  const currentConversation = data?.conversations.find(c => c.id === selectedConversation);
  const debug = useQuery({ queryKey: ['debug', selectedConversation], queryFn: () => api.debug.query({ conversationId: selectedConversation }), enabled: mode === 'debug' && !!selectedConversation });
  useEffect(() => {
    if (!data) return;
    const subscription = api.changes.subscribe({ lastEventId: String(data.cursor) }, {
      onData: event => {
        if (event.data.kind === 'reset') {
          setConversationId(''); setSelectedTask(null); setOptimistic(null); setPreview(null); setQuote(null);
          setOlder([]); setDebugOlder([]); setFiles([]); setText(''); setError(''); setUnread(0);
          setHasOlder(true); setHasDebugOlder(true); lastSequence.current = 0; sendRequest.current = null;
          client.removeQueries({ queryKey: ['debug'] }); client.removeQueries({ queryKey: ['taskProgress'] });
          void client.invalidateQueries({ queryKey: ['snapshot'] }); return;
        }
        if (event.data.kind === 'state') void client.invalidateQueries({ queryKey: ['snapshot'] });
        if (event.data.kind === 'debug') { void client.invalidateQueries({ queryKey: ['debug'] }); void client.invalidateQueries({ queryKey: ['taskProgress'] }); void client.invalidateQueries({ queryKey: ['snapshot'] }); }
      },
      onConnectionStateChange: state => setConnection(state.state),
      onError: err => { setConnection('error'); if (err.data?.code === 'UNAUTHORIZED') void client.invalidateQueries({ queryKey: ['profile'] }); },
    });
    return () => subscription.unsubscribe();
    // The initial cursor is captured once. tRPC tracks the live reconnect cursor thereafter.
  }, [!!data, client]);
  useEffect(() => {
    if (!data) return;
    const latest = data.messages.at(-1)?.sequence ?? 0;
    if (latest > lastSequence.current) {
      if (nearBottom.current || !lastSequence.current) { requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }); setUnread(0); }
      lastSequence.current = latest;
    }
  }, [data]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || mode !== 'normal') { setUnread(0); return; }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bottom = el.getBoundingClientRect().bottom;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 12;
        setUnread(atBottom ? 0 : [...el.querySelectorAll('.message-list article.message')].filter(message => message.getBoundingClientRect().top >= bottom).length);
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
  }, [data?.messages, older, optimistic, mode, showRight]);
  useEffect(() => { setDebugOlder([]); setHasDebugOlder(true); }, [selectedConversation]);
  const send = useMutation({
    mutationFn: (draft: SendDraft) => api.send.mutate({ requestId: draft.requestId, content: draft.content, attachments: draft.attachments.map(file => file.id), replyTo: draft.quote?.id }),
    onSuccess: async () => {
      sendRequest.current = null;
      // Keep the optimistic message until the snapshot contains the durable row.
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
    if (!selected) return;
    setUploading(true); setError('');
    try {
      const incoming: Attachment[] = [];
      for (const file of Array.from(selected)) {
        if (files.length + incoming.length >= 10) throw new Error('每条消息最多 10 个附件');
        if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB`);
        const body = new FormData(); body.append('file', file);
        const uploaded = await request<Attachment>('/api/files', { method: 'POST', body });
        incoming.push(uploaded); setFiles(previous => [...previous, uploaded]);
      }
    } catch (e) { setError((e as Error).message); } finally { setUploading(false); if (inputFile.current) inputFile.current.value = ''; }
  }
  function submit() {
    if (reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)) return;
    const value = { content: text, attachments: files.map(f => f.id), replyTo: quote?.id };
    const serialized = JSON.stringify(value);
    if (sendRequest.current?.payload !== serialized) sendRequest.current = { id: crypto.randomUUID(), payload: serialized };
    nearBottom.current = true; setMode('normal');
    setOptimistic({ id: sendRequest.current!.id, sequence: (data?.messages.at(-1)?.sequence ?? 0) + 1, role: 'user', content: text, attachments: files, replyTo: quote?.id ?? null, createdAt: new Date().toISOString(), delivery: 'pending' });
    requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; });
    setText(''); setFiles([]); setQuote(null); setError('');
    textarea.current?.focus();
    send.mutate({ requestId: sendRequest.current!.id, content: text, attachments: files, quote });
  }
  function openTask(task: Task) { setSelectedTask(task); }
  async function loadOlder() {
    const before = messages[0]?.sequence; if (!before) return;
    setLoadingOlder(true);
    const oldHeight = scroll.current?.scrollHeight ?? 0;
    try { const page = await api.history.query({ before }); setOlder(existing => [...page, ...existing]); setHasOlder(page.length === 100); requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop += scroll.current.scrollHeight - oldHeight; }); }
    catch (e) { setError((e as Error).message); } finally { setLoadingOlder(false); }
  }
  async function loadDebugOlder() {
    const before = entries[0]?.id; if (!before) return;
    const page = await api.debug.query({ conversationId: selectedConversation, before });
    setDebugOlder(existing => [...page, ...existing]); setHasDebugOlder(page.length === 100);
  }
  async function logout() {
    await request('/api/auth/logout', { method: 'POST' });
    await client.cancelQueries();
    client.removeQueries({ predicate: query => query.queryKey[0] !== 'profile' });
    client.setQueryData(['profile'], { user: null });
  }
  const messages = [...new Map([...older, ...(optimistic && !data?.messages.some(m => m.id === optimistic.id) ? [optimistic] : []), ...(data?.messages ?? [])].map(m => [m.id, m])).values()].sort((a, b) => a.sequence - b.sequence);
  const entries = [...new Map([...debugOlder, ...(debug.data ?? [])].map(e => [e.id, e])).values()].sort((a, b) => a.id - b.id);
  const groups = new Map<string, Task[]>();
  for (const task of data?.tasks ?? []) { const label = date(task.updatedAt); groups.set(label, [...(groups.get(label) ?? []), task]); }
  const activeTasks = data?.tasks.filter(t => ['queued', 'running', 'waiting'].includes(t.status)) ?? [];
  const main = data?.conversations.find(c => !c.taskId);
  const workingConversations = data?.conversations.filter(c => c.activity?.phase === 'working' && (!c.taskId || activeTasks.some(t => t.id === c.taskId && t.status === 'running'))) ?? [];
  // Tasks already follow latest progress time. Prefer a worker's concrete action
  // over the main conversation's generic thinking state.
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
    // Celebrate actual completion, never old tasks on the initial page load,
    // a disconnect, or the main assistant merely handing work to a task.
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
  return <div className={`workspace ${showRight ? 'panel-open' : 'panel-closed'}`}>
    <button className={`assistant-profile ${showRight ? 'docked' : 'floating'}`} aria-label={showRight ? '收起活动面板' : '展开活动面板'} onClick={() => setShowRight(v => !v)}>
      <Avatar state={avatarState} /><h2>我的助手</h2><div className="connection-label" role="status">{working ? <WorkingDots /> : <span className={reconnecting ? 'offline-dot' : 'online-dot'} />}<span className="assistant-action" title={statusText}>{statusText}</span></div>
      {otherCount > 0 && <small>另有 {otherCount} 项任务进行中</small>}
    </button>
    <nav className="rail" aria-label="应用导航"><div className="brand-mark" aria-label="我的助手"><Avatar state={avatarState} /></div><IconButton title="聊天" active={mode === 'normal'} onClick={() => setMode('normal')}><MessageCircle size={20} /></IconButton><div className="rail-spacer" /><IconButton title="设置" onClick={() => setShowSettings(true)}><Settings size={20} /></IconButton><div className="user-avatar" title={user.name}>{user.name.slice(0, 1)}</div></nav>
    <main className="chat"><header className="chat-header"><div className="chat-title"><strong>主要聊天</strong><span className="header-subtitle">我的个人助手</span>{main?.baUrl && <a className="task-ba-link chat-ba-link" href={main.baUrl} target="_blank" rel="noopener noreferrer" aria-label="在 BA 中打开主对话" title="在 BA 中打开主对话"><ArrowUpRight size={17} /></a>}</div><div className="header-actions"><div className="mode-switch"><button className={mode === 'normal' ? 'selected' : ''} aria-pressed={mode === 'normal'} onClick={() => setMode('normal')}>常规</button><button className={mode === 'debug' ? 'selected' : ''} aria-pressed={mode === 'debug'} onClick={() => setMode('debug')}>Debug</button></div><button className="mobile-activity" aria-label="查看活动" onClick={() => setShowRight(v => !v)}><PanelRight size={19} /></button></div></header>
      {!showRight && <div className="assistant-space" />}
      <div className="conversation" ref={scroll} onScroll={() => { const el = scroll.current!; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110; }}>
        {snapshot.isPending ? <div className="empty"><LoaderCircle className="spin" size={24} /><p>正在加载消息</p></div> : snapshot.error && mode === 'normal' ? <div className="empty"><p>暂无可显示的消息</p><button onClick={() => { void snapshot.refetch(); }}>重新加载</button></div> : mode === 'normal' ? <div className="message-list">
          {!!messages.length && hasOlder && (older.length || (data?.messages.length ?? 0) === 100) && <button className="load-older" disabled={loadingOlder} onClick={() => { void loadOlder(); }}>{loadingOlder ? '加载中' : '查看更早消息'}</button>}
          {!messages.length && <div className="empty conversation-empty"><Avatar small /><h2>有什么交给我？</h2><p>交代任务、补充想法，或发一份文件。</p></div>}
          {messages.map((message, i) => {
            const actions = <div className="message-actions">{message.role === 'assistant' && <button disabled={send.isPending} onClick={() => { setQuote(message); textarea.current?.focus(); }}><Reply size={13} />引用回复</button>}</div>;
            return <div key={message.id} id={`message-${message.id}`} className={`message-group ${message.role}`} data-delivery={message.delivery}>
              {(i === 0 || date(messages[i - 1].createdAt) !== date(message.createdAt)) && <div className="time-divider">{date(message.createdAt)}</div>}
              {(message.content || message.replyTo) && <article className={`message ${message.role}`}><div className="message-bubble">
                {message.replyTo && <button className="quoted-message" onClick={() => document.getElementById(`message-${message.replyTo}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })}>↩ {messages.find(m => m.id === message.replyTo)?.content.slice(0, 80) || '引用的消息'}</button>}
                {message.content && <div className="markdown"><Markdown>{message.content}</Markdown></div>}
              </div>{actions}</article>}
              {message.attachments.map(file => <article className={`message message-file ${message.role}`} key={file.id}><button className="attachment" onClick={() => setPreview(file)}><div className="file-badge">{file.name.split('.').pop()?.slice(0, 5).toUpperCase() || 'FILE'}</div><div><strong>{file.name}</strong><small>{formatSize(file.size)} · 点击预览</small></div><ArrowUpRight size={17} /></button>{actions}</article>)}
              {message.role === 'user' && <div className="delivery-status" role="status">{message.delivery !== 'sent' && <>{message.delivery !== 'failed' && <LoaderCircle className="spin" size={11} />}{message.delivery === 'pending' ? '发送中' : message.delivery === 'uncertain' ? '发送确认中' : '发送未完成'}</>}</div>}
            </div>;
          })}
          {connection === 'pending' && main?.status === 'running' && main.activity?.phase === 'working' && <div className="thinking-indicator" role="status" aria-label="助手正在处理当前消息"><WorkingDots /></div>}
        </div> : <div className="debug-list"><div className="debug-tabs">{data?.conversations.map(c => <button key={c.id} className={selectedConversation === c.id ? 'selected' : ''} onClick={() => setConversationId(c.id)}>{c.title}</button>)}</div><div className="debug-caption"><span>执行记录 · 只读</span>{currentConversation?.baUrl && <a href={currentConversation.baUrl} target="_blank" rel="noopener noreferrer">在 BA 中查看 ↗</a>}</div>{(error || snapshot.error) && <div className="error trace" role="alert">{error || snapshot.error?.message}</div>}{data?.conversations.find(c => c.id === selectedConversation)?.error && <div className="error trace">{data.conversations.find(c => c.id === selectedConversation)!.error}</div>}{hasDebugOlder && entries.length >= 100 && <button className="load-older" onClick={() => { void loadDebugOlder().catch(e => setError(e.message)); }}>查看更早记录</button>}{debug.isPending ? <p className="muted">正在加载</p> : debug.error ? <p className="error">记录加载失败，请重试</p> : !entries.length ? <div className="empty"><p>收到任务后，执行记录会显示在这里。</p></div> : entries.map(entry => <div className="trace" key={entry.id}><div className="trace-header"><strong>{DEBUG_LABELS[entry.kind] ?? entry.kind}</strong><time>{time(entry.createdAt)}</time></div><pre>{JSON.stringify(entry.data, null, 2)}</pre></div>)}</div>}
      </div>
      <div className="message-jump-dock">{unread > 0 && mode === 'normal' && <button className="unread" aria-label={`下方还有 ${unread} 条消息，跳到最新消息`} onClick={() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }); }}>{unread}条消息 <ChevronDown size={14} /></button>}</div>
      <div className="composer-wrap">{error && mode === 'normal' && <p className="composer-error error" role="alert">{error}</p>}{quote && <div className="composer-quote"><Reply size={14} /><span>{quote.content.slice(0, 100) || '附件消息'}</span><button aria-label="取消引用" disabled={send.isPending} onClick={() => setQuote(null)}><X size={14} /></button></div>}{!!files.length && <div className="pending-files">{files.map(file => <div key={file.id}><FileText size={14} /><span>{file.name}</span><button aria-label={`移除 ${file.name}`} onClick={() => setFiles(previous => previous.filter(f => f.id !== file.id))} disabled={send.isPending}><X size={13} /></button></div>)}</div>}
        <div className="composer"><input type="file" ref={inputFile} multiple hidden onChange={e => { void upload(e.target.files); }} /><button className="attach-button" aria-label="添加附件" disabled={reset.isPending || uploading || send.isPending} onClick={() => inputFile.current?.click()}>{uploading ? <LoaderCircle className="spin" size={20} /> : <Plus size={22} />}</button><textarea ref={textarea} value={text} rows={1} disabled={reset.isPending} readOnly={send.isPending} aria-busy={send.isPending} placeholder="消息" aria-label="给助手发消息" onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} /><button className="send-button" aria-label="发送" disabled={reset.isPending || send.isPending || uploading || (!text.trim() && !files.length)} onClick={submit}>{send.isPending ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={19} />}</button></div>
        <div className="composer-note">{connection === 'connecting' ? '正在连接…' : connection === 'error' ? '连接中断，正在重连…' : mode === 'debug' ? '输入仍发送给主助手' : 'Enter 发送 · Shift + Enter 换行'}</div>
      </div>
    </main>
    {showRight && <button className="activity-backdrop" aria-label="关闭活动" onClick={() => setShowRight(false)} />}
    {showRight && <aside className="right-panel open"><button className="panel-close" aria-label="关闭活动面板" onClick={() => setShowRight(false)}><X size={18} /></button><div className="activity-heading">活动<span>{activeTasks.length} 项进行中</span></div>{!data?.tasks.length && <div className="activity-empty">任务进展会留在这里。</div>}{[...groups].map(([day, tasks]) => <section key={day}><h3 className="activity-day">{day}</h3>{tasks.map(task => {
      const activity = data?.conversations.find(c => c.taskId === task.id)?.activity;
      const running = task.status === 'running' && !reconnecting && activity?.phase !== 'reconnecting';
      return <button className={`activity ${selectedTask?.id === task.id ? 'selected' : ''}`} key={task.id} onClick={() => openTask(task)}><div className="activity-icon">{running ? <WorkingDots /> : task.status === 'succeeded' ? <Check size={17} /> : ['stopped', 'failed'].includes(task.status) ? <CircleDot size={16} /> : <Clock3 size={17} />}</div><div><strong>{task.title}</strong><p>{task.status === 'running' ? reconnecting || activity?.phase === 'reconnecting' ? '正在重新连接' : activity?.detail || activity?.description || '正在处理' : TASK_LABELS[task.status]}</p><time>{time(task.updatedAt)}</time></div></button>;
    })}</section>)}<div className="right-footer">一个会话，持续跟进。</div></aside>}
    {showSettings && <Modal title="设置" onClose={() => setShowSettings(false)}><div className="settings-profile"><div className="user-avatar">{user.name.slice(0, 1)}</div><div><strong>{user.name}</strong><p>已连接 Blade 账号</p></div></div>{user.isAdmin && <ModelSettings />}<div className="settings-actions"><button className="secondary-button" disabled={send.isPending || uploading || !main} onClick={() => { setShowSettings(false); setResetError(''); setConfirmReset(true); }}>重置助手</button><button className="secondary-button" onClick={() => { void logout().catch(e => setError(e.message)); }}>退出登录</button></div></Modal>}
    {confirmReset && <Modal title="重置助手？" dismissible={!reset.isPending} onClose={() => { if (!reset.isPending) setConfirmReset(false); }}><p className="reset-description">将清空消息、附件、任务和执行记录，停止当前任务，并重新开始对话。此操作无法撤销。</p>{resetError && <p className="error" role="alert">{resetError}</p>}<div className="reset-actions"><button className="secondary-button" disabled={reset.isPending} onClick={() => setConfirmReset(false)}>取消</button><button className="danger-button" disabled={reset.isPending} onClick={() => reset.mutate()}>{reset.isPending ? <><LoaderCircle className="spin" size={14} />正在重置</> : '确认重置'}</button></div></Modal>}
    {preview && <FilePreview file={preview} onClose={() => setPreview(null)} />}
    {selectedTask && <TaskProgress task={data?.tasks.find(t => t.id === selectedTask.id) ?? selectedTask} baUrl={data?.conversations.find(c => c.taskId === selectedTask.id)?.baUrl} onClose={() => setSelectedTask(null)} />}
  </div>;
}

function WorkingDots() { return <span className="working-dots" aria-hidden="true"><i /><i /><i /></span>; }

function TaskProgress({ task, baUrl, onClose }: { task: Task; baUrl?: string | null; onClose: () => void }) {
  const progress = useQuery({ queryKey: ['taskProgress', task.id], queryFn: () => api.taskProgress.query({ taskId: task.id }) });
  return <Modal title={task.title} onClose={onClose} className="task-progress-modal" titleAction={baUrl && <a className="task-ba-link" href={baUrl} target="_blank" rel="noopener noreferrer" aria-label="在 BA 中打开原始会话" title="在 BA 中打开原始会话"><ArrowUpRight size={17} /></a>}><div className="task-progress-status">{TASK_LABELS[task.status]}</div>
    {progress.isPending ? <p className="muted">正在加载进度…</p> : progress.error ? <div className="empty"><p>进度加载失败</p><button onClick={() => { void progress.refetch(); }}>重新加载</button></div> : !progress.data.length ? <p className="muted">暂无工具调用进度</p> : <ol className="task-progress-list">{progress.data.map(step => <li key={step.id}><span className="task-progress-icon" aria-label={step.completed ? '调用结束' : '执行中'}>{step.completed ? <Check size={15} /> : <WorkingDots />}</span><p>{step.description}</p></li>)}</ol>}
  </Modal>;
}

const DEBUG_LABELS: Record<string, string> = { user: '用户输入', assistant: '智能体输出', tool: '工具结果', error: '运行错误', delegated: '任务委派', appended: '追加指令', stopped: '任务已停止', published_message: '发布用户消息', connection_error: '连接信息', delivery_uncertain: '发送确认' };
function formatSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }
function Modal({ title, children, onClose, wide, className = '', titleAction, dismissible = true }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; className?: string; titleAction?: ReactNode; dismissible?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); dialog.current?.querySelector<HTMLButtonElement>('[aria-label="关闭"]')?.focus(); return () => dialog.current?.close(); }, []);
  return <dialog ref={dialog} className={`modal ${wide ? 'wide' : ''} ${className}`} onCancel={e => { if (!dismissible) e.preventDefault(); else onClose(); }} onClick={e => { if (dismissible && e.target === e.currentTarget) onClose(); }}><header><div className="modal-title"><h2>{title}</h2>{titleAction}</div><button onClick={onClose} disabled={!dismissible} aria-label="关闭"><X size={19} /></button></header>{children}</dialog>;
}
function FilePreview({ file, onClose }: { file: Attachment; onClose: () => void }) {
  const [content, setContent] = useState(''); const [blobUrl, setBlobUrl] = useState(''); const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); let objectUrl = '';
    void fetch(`/api/files/${file.id}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('文件加载失败');
      const bytes = await response.blob();
      const text = file.mime.startsWith('text/') || file.mime === 'application/json' ? await bytes.text() : '';
      setContent(text);
      const source = file.mime === 'text/html' ? htmlPreviewDocument(text) : bytes;
      objectUrl = URL.createObjectURL(new Blob([source], { type: file.mime })); setBlobUrl(objectUrl);
    }).catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id, file.mime]);
  return <Modal title={file.name} onClose={onClose} wide><div className="preview-toolbar"><span>{formatSize(file.size)}</span><a className="secondary-button" href={`/api/files/${file.id}`} download={file.name}><Download size={14} />下载</a></div>{error ? <p className="error">{error}</p> : !blobUrl ? <div className="empty"><LoaderCircle className="spin" size={22} /></div> : file.mime === 'text/html' ? <iframe title={file.name} sandbox="allow-scripts" referrerPolicy="no-referrer" src={blobUrl} className="html-preview" /> : file.mime.startsWith('image/') ? <img className="image-preview" src={blobUrl} alt={file.name} /> : file.mime === 'text/markdown' ? <div className="markdown preview-markdown"><Markdown>{content}</Markdown></div> : file.mime.startsWith('text/') || file.mime === 'application/json' ? <pre className="text-preview">{content}</pre> : <div className="empty"><FileText size={30} /><p>下载后查看此文件</p></div>}</Modal>;
}

function htmlPreviewDocument(content: string) {
  // Keep an opaque sandbox origin: scripts can drive the artifact's UI, but
  // cannot read the parent DOM/cookies. Block API requests and embedded frames;
  // permit inline code and common CDN dependencies used by generated HTML.
  const document = new DOMParser().parseFromString(content, 'text/html');
  document.querySelectorAll('base, meta[http-equiv="refresh" i]').forEach(element => element.remove());
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.tailwindcss.com https://unpkg.com; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  document.head.prepend(policy);
  // A frame inserted into a modal can initially have a zero-sized viewport.
  // Notify responsive artifacts after layout, including later modal resizes.
  const layout = document.createElement('script');
  layout.textContent = `(() => {
    let width = 0, height = 0;
    const refresh = () => requestAnimationFrame(() => {
      if (innerWidth > 0 && innerHeight > 0 && (width !== innerWidth || height !== innerHeight)) {
        width = innerWidth; height = innerHeight;
        dispatchEvent(new Event('resize'));
      }
    });
    new ResizeObserver(refresh).observe(document.documentElement);
    addEventListener('load', refresh);
    refresh();
  })();`;
  document.body.append(layout);
  return `<!DOCTYPE html>\n${document.documentElement.outerHTML}`;
}
