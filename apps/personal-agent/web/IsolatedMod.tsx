import { LayoutAppearance } from './LayoutSlots';
import { layoutCommand, type LayoutCommand } from '../shared/mod-layout';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';

const shell = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'"><style>body{font:14px system-ui;margin:12px;color:#233b49}button,input,select,textarea{font:inherit}button{cursor:pointer}*{box-sizing:border-box}</style></head><body></body></html>`;
export interface ModViewInput { state: unknown; config: unknown; data: unknown }
export default function IsolatedMod({ code, input, actions, onState, onAction, onLayout }: {
  code: string; input: ModViewInput; actions: Record<string,{write:boolean}>; onState: (state: unknown) => void;
  onLayout?: (command:LayoutCommand)=>void;
  onAction: (action: { name: string; args: unknown }) => Promise<unknown>;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const appearance=useContext(LayoutAppearance);
  const applyAppearance=useCallback(()=>{const node=frame.current;
const doc=node?.contentDocument;if(!node||!doc?.body)return;const style=getComputedStyle(node);doc.documentElement.style.backgroundColor=getComputedStyle(node.closest('.layout-node')??node).backgroundColor;doc.body.style.fontFamily=style.fontFamily;doc.body.style.fontSize=style.fontSize;doc.body.style.color=style.color;for(const key of ['canvas','panel','foreground','muted','header','input','user','assistant','border','accent'])doc.documentElement.style.setProperty(`--layout-${key}`,style.getPropertyValue(`--layout-${key}`));},[]);
  useLayoutEffect(applyAppearance,[appearance]);
  const worker = useRef<Worker | null>(null);
  const current = useRef({ input, actions, onState, onAction, onLayout }); current.current = { input, actions, onState, onAction, onLayout };
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const output = useRef(''); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const running = useRef(false);
  const eventType = useRef('mount');
  const refreshPending = useRef(false);
  const pendingInput = useRef<unknown>(undefined);
  const painting = useRef(false);
  const paint = useCallback(() => {
    const doc = frame.current?.contentDocument; if (!doc) return;
    const focused = doc.activeElement as HTMLInputElement | null;
    const target = focused?.id; const start = focused?.selectionStart; const end = focused?.selectionEnd;
    const action = focused?.dataset.action; const tag = focused?.tagName;
    const scroll = doc.documentElement.scrollTop;
    painting.current = true;
    try {
    doc.body.innerHTML = DOMPurify.sanitize(output.current, {
      FORCE_BODY: true,
      FORBID_TAGS: ['script','iframe','object','embed','meta','link','base','form','a','audio','video','source'],
      FORBID_ATTR: ['href','srcset','target','action','formaction','autofocus'],
    });
    if (doc.body.querySelectorAll('*').length > 2000) { doc.body.replaceChildren(); setError('组件内容过多，已停用显示'); return; }
    const matches = !target && action ? [...doc.querySelectorAll<HTMLInputElement>('[data-action]')].filter(el=>el.dataset.action===action&&el.tagName===tag) : [];
    const next = target ? doc.getElementById(target) as HTMLInputElement | null : matches.length===1 ? matches[0] : null;
    next?.focus();
    if (next && start != null && end != null && ['text','search','url','tel','password','textarea'].includes(next.type)) next.setSelectionRange(start, end);
    doc.documentElement.scrollTop = scroll;
    } finally { painting.current = false; }
  }, []);
  const dispatch = useCallback((event: unknown) => {
    if (!worker.current) return;
    if (running.current) {
      if (event && typeof event === 'object' && 'type' in event && ['input','change'].includes(String(event.type))) pendingInput.current = event;
      return;
    }
    eventType.current = event && typeof event === 'object' && 'type' in event ? String(event.type) : 'mount';
    if (['click','input','change','keydown','pointerdown','pointerup'].includes(eventType.current)) setError('');
    running.current = true; setBusy(true);
    timer.current = setTimeout(() => { worker.current?.terminate(); worker.current = null; running.current = false; setBusy(false); setError('组件响应超时，已停止。可以让助手修复或恢复默认界面。'); }, 3000);
    worker.current.postMessage({ code, input: { ...current.current.input, event } });
  }, [code]);
  useEffect(() => {
    const instance = new Worker(new URL('./mod-worker.ts', import.meta.url), { type: 'module' });
    worker.current = instance; setError('');
    instance.onmessage = async ({ data }) => {
      if(worker.current!==instance)return;
      clearTimeout(timer.current); running.current = false; setBusy(false);
      if (data.error) { setError(data.error); instance.terminate(); worker.current = null; return; }
      const value = data.value;
      if (!value || typeof value.html !== 'string' || JSON.stringify(value.state ?? null).length > 24000) { setError('组件返回格式错误'); return; }
      output.current = value.html; paint();
      current.current.input.state = value.state ?? null;
      current.current.onState(value.state ?? null);
      if(value.layout){try{if(!['click','input','change','keydown','pointerup'].includes(eventType.current))throw Error('布局操作需要用户交互');const command=layoutCommand.parse(value.layout);if(!current.current.onLayout)throw Error('当前预览不支持此布局操作');current.current.onLayout(command);}catch(e){setError((e as Error).message);}}
      if (value.action) {
        const spec = typeof value.action.name === 'string' && Object.hasOwn(current.current.actions,value.action.name) ? current.current.actions[value.action.name] : undefined;
        if (!spec) setError('组件请求了未声明的动作');
        else if (['result','data'].includes(eventType.current) || spec.write && eventType.current === 'mount') setError('页面恢复和结果刷新不重复执行动作；请通过用户操作发起写入');
        else {
        running.current = true; setBusy(true);
        try {
          const result = await current.current.onAction(value.action);
          if (worker.current === instance) { running.current = false; refreshPending.current = false; dispatch({ type: 'result', name: value.action.name, result }); }
        } catch (error) { if (worker.current === instance) { running.current = false; setBusy(false); setError((error as Error).message); } }
        }
      }
      if(worker.current!==instance)return;
      if (!running.current) {
        if (pendingInput.current) { const next = pendingInput.current; pendingInput.current = undefined; dispatch(next); } else if (refreshPending.current) { refreshPending.current = false; dispatch({ type: 'data' }); }
      }
    };
    instance.onerror = () => { clearTimeout(timer.current); running.current = false; setBusy(false); setError('组件加载失败，可以恢复默认界面。'); instance.terminate(); };
    dispatch({ type: 'mount' });
    return () => { clearTimeout(timer.current); instance.terminate(); worker.current = null; running.current = false; pendingInput.current = undefined; refreshPending.current = false; };
  }, [dispatch, paint]);
  useEffect(() => {
    if (running.current) refreshPending.current = true; else dispatch({ type: 'data' });
  }, [input.data, input.config, dispatch]);
  function loaded() {
    applyAppearance();paint(); const doc = frame.current?.contentDocument; if (!doc) return;
    for (const name of ['click','input','change','keydown','pointerdown','pointerup']) {
      doc.addEventListener(name, event => {
        if (painting.current) return;
        const target = event.target as HTMLElement;
        const action = target.closest<HTMLElement>('[data-action]');
        if (!action || name.startsWith('pointer') && action.dataset.pointer !== 'true' || name === 'keydown' && action.dataset.keyboard !== 'true') return;
        const control = (['INPUT','TEXTAREA','SELECT'].includes(target.tagName) ? target : action) as HTMLInputElement;
        if (name === 'click' && ['INPUT','TEXTAREA','SELECT'].includes(target.tagName) && !['button','submit','reset'].includes(control.type)) return;
        if (name === 'input' && (target.tagName === 'SELECT' || ['checkbox','radio'].includes(control.type))) return;
        const pointer = event as PointerEvent;
        dispatch({ type: name, action: action.dataset.action, id: action.id, value: action.hasAttribute('value') ? control.value : action.dataset.value ?? control.value, checked: control.checked,
          key: (event as KeyboardEvent).key, x: pointer.offsetX, y: pointer.offsetY });
      });
    }
  }
  return <div className="isolated-mod" aria-busy={busy}>{error && <p role="alert" className="error">{error}</p>}<iframe ref={frame} title="定制面板" sandbox="allow-same-origin" srcDoc={shell} onLoad={loaded} style={{ width: '100%', height: '100%', minHeight:120, border: 0, pointerEvents: busy ? 'none' : undefined }} /></div>;
}
