import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@blade-hq/ui/components/button';
import { Check, LoaderCircle } from 'lucide-react';
import { api } from './api';
import { CardShell } from './MessageCard';
import { previewCardData, type CardType, type MessageCard } from '../shared/cards';
import { SampleForm, blankSample, type SampleValue } from './CardSampleForm';

const LAYOUT_NOTES: Record<string, string> = {
  decision: '几件需要用户拍板的事，每件一句标题加一句说明。',
  steps: '按顺序列出的步骤，每步有状态：排队、进行中、完成、未完成。',
  table: '一批同结构的条目，按列摆开。',
  metrics: '几个数值和它们的构成。',
  timeline: '按时间列出发生过的事。',
  brief: '一段说明配一张图，图片可以是一张地图、现场照片或截图。',
  collect: '两到八项要用户填写的信息，用户提交后变成一条对话消息。',
};

/**
 * Read-only view of one card. Definitions change through the assistant — the
 * fields here describe what the assistant will fill in. Only the sample data,
 * which nothing else reads, is edited in place.
 */
export function CardDetail({ card, onBack, onError }: { card: CardType; onBack: () => void; onError: (message: string) => void }) {
  const client = useQueryClient();
  const [sample, setSample] = useState<SampleValue | null>(() => (card.definition.sample as SampleValue | undefined) ?? null);
  const [invalid, setInvalid] = useState('');
  const [sent, setSent] = useState('');
  const [saved, setSaved] = useState(false);

  // Keep the editor in sync when the list refetches this card.
  useEffect(() => { setSample((card.definition.sample as SampleValue | undefined) ?? null); }, [card.definition.sample]);

  const save = useMutation({
    mutationFn: () => api.cardSaveSample.mutate({ id: card.id, sample }),
    onSuccess: () => { setSaved(true); setInvalid(''); void client.invalidateQueries({ queryKey: ['cards'] }); },
    onError: (e) => { setSaved(false); setInvalid(e.message); onError(e.message); },
  });
  const preview = useMutation({
    mutationFn: () => api.cardPreview.mutate({ id: card.id }),
    onSuccess: () => { setSent('已发到对话。'); void client.invalidateQueries({ queryKey: ['snapshot'] }); },
    onError: e => onError(e.message),
  });

  const previewData = previewCardData({ layout: card.definition.layout, sample: sample ?? card.definition.sample });
  const previewCard: MessageCard = {
    typeId: card.id, name: card.definition.name, layout: card.definition.layout,
    actions: card.definition.actions, data: previewData, response: null,
  };

  return <div className="card-detail">
    <button type="button" className="cards-link card-detail-back" onClick={onBack}>← 回到卡片列表</button>

    <div className="card-detail-grid">
      <div className="card-detail-meta">
        <h3 className="card-detail-name">{card.definition.name}</h3>
        <p className="cards-list-meta">{card.builtin ? '内置' : '自定义'} · {card.definition.layout} · 版本 {card.revision}</p>
        <p className="card-detail-description">{card.definition.description}</p>

        <dl className="card-detail-list">
          <dt>什么时候用</dt>
          <dd>{card.definition.trigger}</dd>
          <dt>版式</dt>
          <dd>{LAYOUT_NOTES[card.definition.layout]}</dd>
          <dt>助手要填的字段</dt>
          <dd>{card.definition.fields.length
            ? <ul className="card-detail-fields">{card.definition.fields.map(field => <li key={field.key}>
              <code>{field.key}</code> {field.label}{field.required ? '（必填）' : ''} · {field.type}
            </li>)}</ul>
            : <span className="muted">这个版式的结构固定，助手只填内容。</span>}</dd>
          <dt>按钮</dt>
          <dd>{card.definition.actions.length
            ? <ul className="card-detail-fields">{card.definition.actions.map(action => <li key={action.id}>
              <strong>{action.label}</strong> → 发一段文字：{action.text}
            </li>)}</ul>
            : <span className="muted">没有按钮，只展示。</span>}</dd>
        </dl>
        <p className="settings-hint">{card.builtin
          ? '内置卡片不能改定义，也不能删除；不用时可以在这里停用，或者用「用对话新建」建一张自己的。'
          : '名称、说明、版式和按钮都通过对话修改（列表里的「用对话修改」）。这里只调示例数据。'}</p>
      </div>

      <div className="card-detail-preview">
        <p className="card-detail-preview-label">预览</p>
        <div className="card-detail-preview-stage"><CardShell card={previewCard} /></div>

        <div className="card-detail-sample-head">
          <span className="card-detail-sample-label">示例数据</span>
          {sample && <button type="button" className="cards-link" onClick={() => { setSample(null); setSaved(false); setInvalid(''); }}>清空，用占位内容</button>}
        </div>
        {sample
          ? <SampleForm layout={card.definition.layout} value={sample}
              onChange={next => { setSample(next); setSaved(false); setInvalid(''); }}
              onError={message => setInvalid(message)} />
          : <Button type="button" variant="outline" size="sm" onClick={() => { setSample(blankSample(card.definition.layout)); setSaved(false); }}>{card.definition.layout === 'brief' ? '填写说明并选一张图' : '填写示例数据'}</Button>}
        {card.definition.layout === 'brief' && <p className="settings-hint">配图先上传，再在预览里点开看大图；发到对话时助手会用自己的附件发图。</p>}
        {invalid && <p className="card-detail-error" role="alert">{invalid}</p>}

        <div className="card-detail-actions">
          <Button type="button" variant="outline" size="sm" disabled={!sample || save.isPending}
            onClick={() => save.mutate()}>
            {save.isPending ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : saved ? <Check size={14} aria-hidden="true" /> : null}
            {saved ? '已保存' : '保存示例数据'}
          </Button>
          <Button type="button" size="sm" disabled={preview.isPending} onClick={() => { setSent(''); preview.mutate(); }}>
            {preview.isPending ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
            发到对话看看
          </Button>
          {sent && <span className="cards-probe-sent" role="status">{sent}</span>}
        </div>
      </div>
    </div>
  </div>;
}
