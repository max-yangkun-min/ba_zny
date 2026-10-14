import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ModelSettings as Settings } from '../shared/types';
import { api } from './api';

const LEVEL_LABELS: Record<string, string> = { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '更高', max: '最高' };

export function ModelSettings() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['modelSettings'], queryFn: () => api.modelSettings.get.query() });
  const [draft, setDraft] = useState<Pick<Settings, 'model' | 'reasoningLevel'> | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useMutation({ mutationFn: () => api.modelSettings.save.mutate(value), onSuccess: async () => {
    setSaved(true); setDraft(null); await client.invalidateQueries({ queryKey: ['modelSettings'] });
  } });
  const models = query.data?.models ?? [];
  const value = draft ?? query.data?.settings ?? { model: '', reasoningLevel: null };
  const model = models.find(model => model.id === value.model);
  const levels = model?.reasoningLevels ?? [];
  if (query.isPending) return <p className="muted">正在加载模型设置…</p>;
  if (query.error) return <div className="model-settings"><p className="error">{query.error.message}</p><button type="button" className="secondary-button" onClick={() => { void query.refetch(); }}>重新加载</button></div>;
  return <section className="model-settings" aria-label="统一模型设置">
    <h3>统一模型设置</h3><p className="muted">仅管理员可修改，所有用户的助手和任务使用同一配置。</p>
    <label>模型<select value={value.model} disabled={save.isPending} onChange={event => {
      const next = models.find(model => model.id === event.target.value)!;
      setDraft({ model: next.id, reasoningLevel: (next.defaultReasoningLevel || next.reasoningLevels?.find(level => level !== 'off') || null) as Settings['reasoningLevel'] });
      setSaved(false); save.reset();
    }}><option value="" disabled>选择模型</option>{models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</select></label>
    <label>思考强度<select value={value.reasoningLevel ?? ''} disabled={save.isPending || !levels.length} onChange={event => { setDraft({ model: value.model, reasoningLevel: event.target.value as Settings['reasoningLevel'] }); setSaved(false); save.reset(); }}>
      {!levels.length && <option value="">此模型使用固定思考设置</option>}{levels.map(level => <option key={level} value={level}>{LEVEL_LABELS[level] ?? level}</option>)}
    </select></label>
    <p className="muted">保存后对后续消息和任务生效，正在处理的内容会继续完成。</p>
    {save.error && <p className="error" role="alert">{save.error.message}</p>}
    {saved && <p role="status">已保存</p>}
    <button type="button" className="secondary-button" disabled={save.isPending || !model} onClick={() => save.mutate()}>{save.isPending ? '正在保存…' : '保存配置'}</button>
  </section>;
}
