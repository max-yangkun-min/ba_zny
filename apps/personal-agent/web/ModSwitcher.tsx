import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, Layers } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@blade-hq/ui/components/dropdown-menu';
import type { Mod } from '../shared/mod';
import { api } from './api';

const Switching = createContext<{ currentId?: string; select: (mod?: Mod) => void } | null>(null);
export function ModSwitchProvider({ currentId, select, children }: { currentId?: string; select: (mod?: Mod) => void; children: ReactNode }) {
  return <Switching.Provider value={{ currentId, select }}>{children}</Switching.Provider>;
}

// The platform owns this entry, including inside modal and fullscreen surfaces.
export function ModSwitcher({ beforeSelect, inline = false }: { beforeSelect?: () => void; inline?: boolean } = {}) {
  const context = useContext(Switching);
  const [open, setOpen] = useState(false);
  const closedByBlur = useRef(false);
  const mods = useQuery({ queryKey: ['mods'], queryFn: () => api.mods.query(), enabled: open && !!context });
  useEffect(() => {
    if (!open) return;
    // An iframe click cannot reach Radix's document-level outside pointer listener.
    const close = () => { closedByBlur.current = true; setOpen(false); };
    window.addEventListener('blur', close);
    return () => window.removeEventListener('blur', close);
  }, [open]);
  if (!context) return null;
  function choose(mod?: Mod) {
    beforeSelect?.();
    context?.select(mod);
  }
  return <DropdownMenu open={open} onOpenChange={value=>{closedByBlur.current=false;setOpen(value);}} modal={false}>
    <DropdownMenuTrigger asChild><button type="button" title={`当前：${mods.data?.find(mod=>mod.id===context.currentId)?.config.name??'默认助手'}`} className={`mod-switch-trigger ${inline?'mod-switch-inline':'mod-switch-fixed'}`}><Layers size={15} aria-hidden="true" /><span>切换 Mod</span><ChevronDown size={13} aria-hidden="true" /></button></DropdownMenuTrigger>
    <DropdownMenuContent onCloseAutoFocus={event=>{if(closedByBlur.current){event.preventDefault();closedByBlur.current=false;}}} portalContainer={document.fullscreenElement} className="mod-switch-menu" align="end" sideOffset={8} collisionPadding={12}>
      <DropdownMenuLabel>选择工作界面</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => choose()}><span className="mod-switch-check">{!context?.currentId && <Check size={15} />}</span><span>默认助手<small>关闭所有 Mod，回到日常对话</small></span></DropdownMenuItem>
      <DropdownMenuSeparator />
      {mods.data?.filter(mod => !mod.archived).map(mod => <DropdownMenuItem key={mod.id} onSelect={() => choose(mod)}><span className="mod-switch-check">{context?.currentId === mod.id && <Check size={15} />}</span><span>{mod.config.name}</span></DropdownMenuItem>)}
      {context && mods.isPending && <output className="mod-switch-notice">正在加载工作界面…</output>}
      {mods.error && <p className="mod-switch-notice" role="alert">列表加载失败，仍可切回默认助手。<button type="button" onClick={() => void mods.refetch()}>重试</button></p>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
