import { useEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Globe2, X, Maximize2, Minimize2, LoaderCircle, RefreshCw, Check } from 'lucide-react';
import type { BrowserCard as BrowserCardData } from '../shared/types';
import { createRequestId } from './request-id';
import { describeError, request } from './api';
import type { BrowserCapability } from '@blade-hq/agent-client';
import './browser.css';

export function BrowserCard({ browser, onOpen }: { browser: BrowserCardData; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [browser.conversationId, browser.status, browser.previewRevision]);
  return <article className="message browser-message"><section className="browser-card" aria-label="浏览器卡片">
    <div className="browser-card-heading"><span className="browser-card-icon"><Globe2 size={23} /></span><div><strong>浏览器</strong><p>已打开 · {browser.title}</p></div></div>
    <button className="browser-card-preview" onClick={onOpen} aria-label="展开浏览器预览">
      {!failed ? <img src={`/api/browser/${browser.conversationId}/preview?status=${encodeURIComponent(browser.status)}&revision=${browser.previewRevision ?? 0}`} alt={`${browser.host} 的真实页面预览`} onError={() => setFailed(true)} /> : <span><Globe2 size={30} />{browser.host}<small>点击查看实时页面</small></span>}
    </button>
    <button className="browser-card-open" onClick={onOpen}>打开预览</button>
  </section></article>;
}

const controlKey = (conversationId: string) => `pa-browser-control:${conversationId}`;
/** A page reload skips React unmount. Release only this tab's previous controllers. */
export function releaseReloadedBrowserControls() {
  if (performance.getEntriesByType('navigation')[0]?.toJSON().type !== 'reload') return;
  try {
    for (const key of Object.keys(sessionStorage).filter(key => key.startsWith('pa-browser-control:'))) {
      const conversationId = key.slice('pa-browser-control:'.length); const controller = sessionStorage.getItem(key);
      if (!controller) continue;
      void request(`/api/browser/${encodeURIComponent(conversationId)}/manual-control/stop?controller=${encodeURIComponent(controller)}`, { method: 'POST' }).then(() => { if (sessionStorage.getItem(key) === controller) sessionStorage.removeItem(key); }).catch(() => undefined);
    }
  } catch { /* Storage may be unavailable; the browser lease still expires. */ }
}

type Tab = { id: string; title: string; url: string };
function host(url: string) { try { return new URL(url).hostname; } catch { return '网页'; } }

/** The card and panel refer to the same PA conversation and BA browser, never a new login session. */
export function BrowserPanel({ browser, onClose, controlRef, toolbar }: { browser: BrowserCardData; onClose: () => void; controlRef?: { current: { release: () => Promise<void> } | null }; toolbar?: ReactNode }) {
  const [capability, setCapability] = useState<{ conversationId: string; policy: BrowserCapability } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const value = await request<BrowserCapability>(`/api/browser/${browser.conversationId}/capability`);
        if (!cancelled) setCapability({ conversationId: browser.conversationId, policy:value });
      } catch { /* A policy read failure does not grant browser access. */ }
    };
    setCapability(null); void refresh();
    const timer = setInterval(() => { void refresh(); }, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [browser.conversationId]);
  const policy=capability?.conversationId===browser.conversationId ? capability.policy : null;
  if (policy?.enabled !== true) return policy ? <section className="browser-message" role="status"><p>浏览器已禁用，请联系管理员开启。</p><button onClick={onClose}>关闭</button></section> : null;
  return <AvailableBrowserPanel browser={browser} onClose={onClose} controlRef={controlRef} toolbar={toolbar} />;
}

function AvailableBrowserPanel({ browser, onClose, controlRef, toolbar }: { browser: BrowserCardData; onClose: () => void; controlRef?: { current: { release: () => Promise<void> } | null }; toolbar?: ReactNode }) {
  const base = `/api/browser/${browser.conversationId}`;
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [target, setTarget] = useState(browser.tabId);
  const [manual, setManual] = useState(false);
  const manualRef = useRef(false);
  const [changing, setChanging] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [ready, setReady] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const ime = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const frameSize = useRef({ width: 1280, height: 800 });
  const socket = useRef<WebSocket | null>(null);
  const streamReady = useRef(false);
  const objectUrl = useRef('');
  const controller = useRef('');
  if (!controller.current) controller.current = `pa-${createRequestId()}`;
  // Serialize start/stop, including unmount: a late start must never outlive its stop.
  const controls = useRef<Promise<unknown>>(Promise.resolve());
  const control = (op: 'start' | 'stop', keepalive = false) => {
    const pending = controls.current.catch(() => undefined).then(async () => {
      const key = controlKey(browser.conversationId);
      if (op === 'start') { try { sessionStorage.setItem(key, controller.current); } catch { /* Private mode. */ } }
      const result = await request(`${base}/manual-control/${op}?controller=${controller.current}`, { method: 'POST', keepalive });
      if (op === 'stop') { try { if (sessionStorage.getItem(key) === controller.current) sessionStorage.removeItem(key); } catch { /* Private mode. */ } }
      return result;
    });
    controls.current = pending; return pending;
  };
  const send = (data: unknown) => { if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(data)); };
  const input = (data: unknown) => { if (manualRef.current && streamReady.current) send(data); };
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const result = await request<{ data?: Tab[] }>(`${base}/tabs`);
        if (!cancelled) {
          const list = result.data ?? []; setTabs(list);
          setTarget(current => list.some(t => t.id === current) ? current : list[0]?.id ?? '');
        }
      } catch { /* The live stream presents connection failures and retry. */ }
    };
    void poll(); const timer = setInterval(() => { void poll(); }, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [base, retry]);
  useEffect(() => {
    let cancelled = false; let retries = 0; let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      let disabled = false;
      const url = new URL(`${base}/stream`, window.location.href); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      if (target) url.searchParams.set('target', target);
      setHasFrame(false); streamReady.current = false;
      const ws = new WebSocket(url); ws.binaryType = 'arraybuffer'; socket.current = ws; setReady(false);
      ws.onmessage = e => {
        if (cancelled || socket.current !== ws) return;
        if (typeof e.data !== 'string') {
          const bytes = e.data as ArrayBuffer; if (bytes.byteLength < 8) return;
          const view = new DataView(bytes);
          frameSize.current = { width: view.getUint16(0, true), height: view.getUint16(2, true) };
          const next = URL.createObjectURL(new Blob([new Uint8Array(bytes, 6)], { type: 'image/jpeg' }));
          if (image.current) image.current.src = next;
          if (objectUrl.current) URL.revokeObjectURL(objectUrl.current); objectUrl.current = next;
          setHasFrame(true); setError(''); retries = 0; send({ type: 'ack', n: view.getUint16(4, true) }); return;
        }
        let message: any; try { message = JSON.parse(e.data); } catch { return; }
        if (message.type === 'pa:ready') {
          streamReady.current = true; setReady(true); setError('');
          if (manualRef.current) void control('start').catch((error) => { manualRef.current = false; setManual(false); setError(describeError('控制连接未确认，请重新接管', error)); });
        }
        if (message.type === 'error') { if (message.code === 'BROWSER_DISABLED') disabled = true; setError(message.msg || '浏览器暂时无法连接'); }
        if (message.type === 'active' && !manualRef.current && message.id) setTarget(message.id);
        if (Array.isArray(message.tabs)) setTabs(message.tabs);
      };
      ws.onclose = event => {
        if (cancelled || socket.current !== ws) return;
        if (disabled || event.code === 1008) { setReady(false); setError('浏览器已禁用，请联系管理员开启。'); return; }
        streamReady.current = false; setReady(false); setError('连接已中断，正在重新连接…');
        if (retries++ < 6) timer = setTimeout(connect, Math.min(1000 * 2 ** retries, 10000));
        else setError('浏览器暂时无法连接，请重新连接');
      };
      ws.onerror = () => { /* onclose owns bounded reconnection. */ };
    };
    connect();
    const ping = setInterval(() => send({ type: 'ping', t: performance.now() }), 5000);
    return () => { cancelled = true; clearTimeout(timer); clearInterval(ping); socket.current?.close(); socket.current = null; };
  }, [base, target, retry]);
  useEffect(() => {
    const heartbeat = setInterval(() => { if (manualRef.current) void control('start').catch((error) => { manualRef.current = false; setManual(false); setError(describeError('控制连接未确认，请重新接管', error)); }); }, 15000);
    return () => { clearInterval(heartbeat); manualRef.current = false; void control('stop', true).catch(() => undefined); if (objectUrl.current) URL.revokeObjectURL(objectUrl.current); };
  }, [base]);
  useEffect(() => {
    if (controlRef) controlRef.current = { release: async () => { manualRef.current = false; await control('stop'); setManual(false); } };
    return () => { if (controlRef) controlRef.current = null; };
  }, [base, controlRef]);
  async function toggleControl() {
    setChanging(true); setError(''); const next = !manual;
    if (!next) manualRef.current = false;
    try {
      await control(next ? 'start' : 'stop'); manualRef.current = next; setManual(next);
      if (next) ime.current?.focus({ preventScroll: true });
    } catch (error) { manualRef.current = false; setManual(true); setError(describeError('控制切换尚未确认，请点“结束控制”重试交还', error)); }
    finally { setChanging(false); }
  }
  const point = (event: { clientX: number; clientY: number }) => {
    const rect = image.current!.getBoundingClientRect(); const size = frameSize.current;
    const scale = Math.min(rect.width / size.width, rect.height / size.height);
    return { x: Math.max(0, Math.min(size.width, (event.clientX - rect.left - (rect.width - size.width * scale) / 2) / scale)), y: Math.max(0, Math.min(size.height, (event.clientY - rect.top - (rect.height - size.height * scale) / 2) / scale)) };
  };
  const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const pointer = (sub: string, event: ReactPointerEvent) => {
    if (!manualRef.current || !hasFrame) return;
    event.preventDefault();
    if (sub === 'down') { event.currentTarget.setPointerCapture(event.pointerId); ime.current?.focus({ preventScroll: true }); }
    input({ type: 'mouse', sub, ...point(event), button: event.button === 2 ? 'right' : 'left', buttons: event.buttons, modifiers: mods(event) });
  };
  const key = (event: ReactKeyboardEvent) => {
    if (!manualRef.current || composing.current || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return;
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return; // textarea input covers Unicode and IME.
    event.preventDefault();
    input({ type: 'key', sub: 'down', key: event.key, modifiers: mods(event) });
    input({ type: 'key', sub: 'up', key: event.key, modifiers: mods(event) });
  };
  const current = tabs.find(t => t.id === target);
  return <aside className={`browser-panel ${expanded ? 'browser-expanded' : ''}`} aria-label="浏览器预览">
    <header className="browser-panel-header"><div><strong>{browser.title}</strong><p>{manual ? '正在由你控制' : '浏览器预览'} · {current ? host(current.url) : browser.host}</p></div><button className={`browser-control ${manual ? 'controlled' : ''}`} disabled={changing || !ready} onClick={() => { void toggleControl(); }}>{changing ? <LoaderCircle size={15} className="spin" /> : manual ? <Check size={15} /> : null}{manual ? '结束控制' : '控制浏览器'}</button>{toolbar&&<div className="surface-controls">{toolbar}</div>}<button aria-label={expanded ? '还原浏览器' : '展开浏览器'} className="icon-button" onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button><button className="icon-button" aria-label="关闭浏览器预览" onClick={onClose}><X size={19} /></button></header>
    <nav className="browser-tabs" aria-label="浏览器标签">{tabs.map(tab => <button key={tab.id} className={tab.id === target ? 'selected' : ''} onClick={() => { if (manualRef.current) void request(`${base}/tabs/${encodeURIComponent(tab.id)}/activate`, { method: 'POST' }).then(() => setTarget(tab.id)).catch((error) => setError(describeError('标签页切换未确认，请重试', error))); else setTarget(tab.id); }} title={tab.title}>{host(tab.url)}</button>)}</nav>
    <div className="browser-stage" ref={stage} onPointerDown={e => pointer('down', e)} onPointerUp={e => pointer('up', e)} onPointerMove={e => { if (e.buttons) pointer('move', e); }} onPointerCancel={e => pointer('up', e)} onContextMenu={e => e.preventDefault()} onWheel={e => { if (!manualRef.current || !hasFrame) return; input({ type: 'wheel', ...point(e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: mods(e) }); }}>
      <img ref={image} alt="实时浏览器画面" draggable={false} style={{ visibility: hasFrame ? 'visible' : 'hidden' }} />
      <textarea ref={ime} className="browser-ime" aria-label="向浏览器输入" disabled={!manual} onKeyDown={key} onPaste={e => { e.preventDefault(); input({ type: 'paste', text: e.clipboardData.getData('text/plain') }); }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={e => { composing.current = false; if (e.currentTarget.value) input({ type: 'key', sub: 'char', text: e.currentTarget.value }); e.currentTarget.value = ''; }} onChange={e => { if (!composing.current && e.currentTarget.value) { input({ type: 'key', sub: 'char', text: e.currentTarget.value }); e.currentTarget.value = ''; } }} />
      {!hasFrame && !error && <div className="browser-connecting"><LoaderCircle className="spin" size={18} />正在连接浏览器</div>}
    </div>
    {error && <div className="browser-warning" role="alert">{error}<button onClick={() => { setError(''); void request(`${base}/wake`, { method: 'POST' }).then(() => setRetry(n => n + 1)).catch((error) => setError(describeError('浏览器尚未恢复，请重试', error))); }}><RefreshCw size={14} />重新连接</button></div>}
    {manual && !error && <footer className="browser-manual-note">你可以在页面中点击、输入或扫码登录。完成后点“结束控制”，再告诉助手继续。</footer>}
  </aside>;
}
