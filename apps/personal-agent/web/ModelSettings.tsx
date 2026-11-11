import { FormSelect } from './FormSelect';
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
  const save = useMutation({ mutationFn: () => api.modelSettings.save.mutate(value), onSuccess: async settings => {
    client.setQueryData<typeof query.data>(['modelSettings'], previous => previous ? { ...previous, settings } : previous);
    setSaved(true); setDraft(null); await client.invalidateQueries({ queryKey: ['modelSettings'] });
  } });
  const models = query.data?.models ?? [];
  const value = draft ?? query.data?.settings ?? { model: '', reasoningLevel: null };
  const model = models.find(model => model.id === value.model);
  const changed = value.model !== query.data?.settings?.model || value.reasoningLevel !== query.data?.settings?.reasoningLevel;
  const levels = model?.reasoningLevels ?? [];
  if (query.isPending) return <p className="muted">正在加载模型设置…</p>;
  if (query.error) return <div className="model-settings"><p className="error" role="alert">{query.error.message === 'Authentication service unavailable' ? '账号验证服务暂时不可用，请稍后重试。' : query.error.message}</p><button type="button" className="secondary-button" disabled={query.isFetching} onClick={() => { void query.refetch(); }}>{query.isFetching ? '正在加载…' : '重新加载'}</button></div>;
  return <section className="model-settings" aria-label="统一模型设置">
    <h3 className="settings-group-title">统一模型设置</h3><p className="settings-hint">仅管理员可修改，所有用户的助手和任务使用同一配置。</p>
    <div className="settings-form-card">
    <label>模型<FormSelect label="模型" value={value.model} disabled={save.isPending} onValueChange={id => {
      const next = models.find(model => model.id === id)!;
      setDraft({ model: next.id, reasoningLevel: (next.defaultReasoningLevel || next.reasoningLevels?.find(level => level !== 'off') || null) as Settings['reasoningLevel'] });
      setSaved(false); save.reset();
    }} options={[
      { value: '', label: '选择模型', disabled: true },
      ...(value.model && !model ? [{ value: value.model, label: `${value.model}（当前配置，暂不可选）`, disabled: true }] : []),
      ...models.map(model => ({ value: model.id, label: model.label })),
    ]} /></label>
    <label>思考强度<FormSelect label="思考强度" value={value.reasoningLevel ?? ''} disabled={save.isPending || !levels.length} onValueChange={level => { setDraft({ model: value.model, reasoningLevel: (level || null) as Settings['reasoningLevel'] }); setSaved(false); save.reset(); }} options={[
      { value: '', label: model && !levels.length ? '此模型使用固定思考设置' : '使用模型默认值', disabled: levels.length > 0 },
      ...(value.reasoningLevel && !levels.includes(value.reasoningLevel) ? [{ value: value.reasoningLevel, label: `${LEVEL_LABELS[value.reasoningLevel] ?? value.reasoningLevel}（当前配置，暂不可选）`, disabled: true }] : []),
      ...levels.map(level => ({ value: level, label: LEVEL_LABELS[level] ?? level })),
    ]} /></label>
    <p className="muted">保存后对后续消息和任务生效，正在处理的内容会继续完成。</p>
    {save.error && <p className="error" role="alert">{save.error.message}</p>}
    {saved && <p role="status">已保存</p>}
    <button type="button" className="secondary-button" disabled={save.isPending || !model || !changed} onClick={() => save.mutate()}>{save.isPending ? '正在保存…' : '保存配置'}</button>
    </div>
  </section>;
}
