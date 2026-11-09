import { savedLayout } from '../shared/mod-layout';
import { useRef, useState } from 'react';
import type { ModSelection } from '../shared/mod';

export const modViewKey = (value?: ModSelection) => value?.draftId ?? value?.id ?? 'default';

export function readModStates(owner: string): Record<string, Record<string, unknown>> {
  try { return JSON.parse(localStorage.getItem(`pa.modViews.${owner}`) || '{}') || {}; }
  catch { return {}; }
}

export function useModState(owner: string, independent = false) {
  const key = `pa.mods.${owner}`;
  const [selection, setSelection] = useState<ModSelection | undefined>(() => {
    if (independent) return undefined;
    try { return JSON.parse((sessionStorage.getItem(key) ?? localStorage.getItem(key)) || 'null') || undefined; } catch { return undefined; }
  });
  const current = useRef(selection); current.current = selection;
  const [saveError, setSaveError] = useState('');
  function change(value: ModSelection | undefined) {
    if (independent) return;
    current.current = value; setSelection(value);
    try { const saved=value?.view?.layout?{...value,view:{...value.view,layout:savedLayout(value.view.layout)}}:value;sessionStorage.setItem(key, JSON.stringify(saved ?? null)); localStorage.setItem(key, JSON.stringify(saved ?? null)); setSaveError(''); }
    catch { setSaveError('界面状态未保存，刷新前请先保存内容。'); }
  }
  return { selection, current, change, saveError };
}
