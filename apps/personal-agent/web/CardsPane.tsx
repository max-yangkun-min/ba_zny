import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { Button } from '@blade-hq/ui/components/button';
import { Download, LoaderCircle, Settings2, Trash2, Upload } from 'lucide-react';
import { api } from './api';
import { createRequestId } from './request-id';
import { CardDetail } from './CardDetail';
import { CardThumb } from './CardThumb';
import { MARKET_PATH } from './CardMarket';
import type { CardType } from '../shared/cards';

/** Cards PA always renders, regardless of the user's card list. They cannot be turned off. */
const SYSTEM_CARDS: { icon: string; name: string; description: string }[] = [
  { icon: '确认', name: '按钮确认', description: '需要你点一下确认或取消时出现' },
  { icon: '提问', name: '原生提问', description: '助手问你问题、你在选项里挑一个时出现' },
  { icon: '授权', name: '连接器授权', description: '连接飞书、邮箱等外部系统时用于授权' },
  { icon: '浏览器', name: '浏览器', description: '助手打开网页时显示当前页面' },
];

const LAYOUT_LABELS: Record<string, string> = { decision: '决策', steps: '进度', table: '清单', metrics: '指标', timeline: '记录', brief: '图文说明', collect: '收集', blocks: '自由组合' };

export function CardsPane({ onError }: { onError: (message: string) => void }) {
  const client = useQueryClient();
  const headingId = useId();
  const [confirmDelete, setConfirmDelete] = useState('');
  const [openId, setOpenId] = useState('');
  const cards = useQuery({ queryKey: ['cards'], queryFn: () => api.cards.query() });
  const refresh = () => client.invalidateQueries({ queryKey: ['cards'] });
  const toggle = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) => api.cardSetEnabled.mutate(input),
    // Flip immediately: a controlled checkbox must reflect the click before the round trip.
    onMutate: (input) => {
      const previous = client.getQueryData<CardType[]>(['cards']);
      if (previous) client.setQueryData(['cards'], previous.map(card => card.id === input.id ? { ...card, enabled: input.enabled } : card));
      return { previous };
    },
    onError: (e, _input, context) => { if (context?.previous) client.setQueryData(['cards'], context.previous); onError(e.message); },
    onSettled: () => void refresh(),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.cardDelete.mutate({ id }),
    onSuccess: () => { setConfirmDelete(''); void refresh(); },
    onError: e => onError(e.message),
  });
  const importInputRef = useRef<HTMLInputElement>(null);
  const importCard = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch('/api/cards/import', { method: 'POST', body: form, credentials: 'include' });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error || '导入卡片失败');
      return body;
    },
    onSuccess: () => void refresh(),
    onError: e => onError(e.message),
  });

  const items: CardType[] = cards.data ?? [];
  const ask = (prompt: string) => window.dispatchEvent(new CustomEvent('pa:ask', { detail: prompt }));
  const [probe, setProbe] = useState('');
  const [target, setTarget] = useState('');
  const [sent, setSent] = useState('');
  // Naming the card in the message is what pins it: the assistant picks cards by
  // name anyway, and a forced argument would bypass its own judgement.
  const send = useMutation({
    mutationFn: ({ content, card }: { content: string; card?: string }) => api.send.mutate({
      requestId: createRequestId(),
      content: card ? `用「${card}」这张卡片：${content}` : content,
    }),
    onSuccess: () => { setProbe(''); setSent('已发到对话，助手正在处理。'); },
    onError: e => onError(e.message),
  });

  // Hooks must stay above this: opening a card swaps the whole pane.
  const opened = items.find(card => card.id === openId);
  if (opened) return <CardDetail card={opened} onBack={() => setOpenId('')} onError={onError} />;

  return <section className="settings-section cards-pane" aria-labelledby={headingId}>
    <p className="settings-hint">助手在对话里用它认为合适的卡片来问你、汇报进度或摆清单。想改哪张卡片，直接跟助手说一句就行，不用在这里填表。</p>

    <h3 className="settings-group-title" id={headingId}>对话里一直会有的卡片</h3>
    <ul className="cards-system">{SYSTEM_CARDS.map(card => <li key={card.name}>
      <span className="cards-system-name">{card.name}</span>
      <span className="cards-system-description">{card.description}</span>
      <span className="cards-system-lock">不可关闭</span>
    </li>)}</ul>

    <div className="cards-heading">
      <h3 className="settings-group-title">助手可用的卡片</h3>
      <div className="cards-heading-actions">
        <a className="cards-link cards-market-link" href={MARKET_PATH}>去卡片市场逛逛</a>
        <input ref={importInputRef} type="file" accept=".zip,application/zip" hidden
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) importCard.mutate(file);
          }} />
        <Button type="button" variant="outline" size="sm" disabled={importCard.isPending} onClick={() => importInputRef.current?.click()}>
          {importCard.isPending ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : <Upload size={14} aria-hidden="true" />}导入卡片
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => ask('帮我新建一张对话卡片，说明你想要的样子和用途。')}><Settings2 size={14} aria-hidden="true" />用对话新建</Button>
      </div>
    </div>

    {cards.isPending ? <p className="muted">正在读取…</p>
      : cards.error ? <p className="error">读取失败，请重试</p>
      : !items.length ? <div className="settings-empty"><Settings2 size={32} aria-hidden="true" /><p>还没有卡片。跟助手说一句就能建一张。</p></div>
      : <ul className="cards-grid">{items.map(card => <li key={card.id} className={`cards-grid-item ${card.enabled ? '' : 'disabled'} ${card.builtin ? 'is-builtin' : 'is-custom'}`}>
        <div className="cards-grid-head">
          <CardThumb card={card} />
          <div className="cards-list-main">
            <button type="button" className="cards-open" onClick={() => setOpenId(card.id)}>{card.definition.name}</button>
            {/* The two kinds behave differently, so the difference is a badge
                rather than a word buried in a metadata line. */}
            <span className={`cards-origin ${card.builtin ? 'builtin' : 'custom'}`}>{card.builtin ? '内置' : '自定义'}</span>
            <span className="cards-list-meta">{LAYOUT_LABELS[card.definition.layout] ?? card.definition.layout}</span>
          </div>
        </div>
        <p className="cards-grid-desc">{card.definition.description}</p>
        <div className="cards-list-actions">
          <label className="cards-switch">
            <input type="checkbox" checked={card.enabled}
              aria-label={`${card.enabled ? '停用' : '启用'}卡片：${card.definition.name}`}
              onChange={e => toggle.mutate({ id: card.id, enabled: e.target.checked })} />
            <span>{card.enabled ? '已启用' : '已停用'}</span>
          </label>
          {!card.builtin && <button type="button" className="cards-link" onClick={() => ask(`帮我改一下卡片「${card.definition.name}」：`)}>用对话修改</button>}
          <a className="cards-link" href={`/api/cards/${card.id}/export`} download aria-label={`导出卡片：${card.definition.name}`}><Download size={12} aria-hidden="true" />导出</a>
          <button type="button" className="cards-link" aria-label={`查看卡片详情：${card.definition.name}`} onClick={() => setOpenId(card.id)}>详细</button>
          {!card.builtin && (confirmDelete === card.id
            ? <span className="cards-confirm"><button type="button" disabled={remove.isPending} onClick={() => remove.mutate(card.id)}>{remove.isPending ? '删除中…' : '确认删除'}</button><button type="button" onClick={() => setConfirmDelete('')}>取消</button></span>
            : <button type="button" className="cards-delete" aria-label={`删除卡片：${card.definition.name}`} disabled={remove.isPending} onClick={() => setConfirmDelete(card.id)}><Trash2 size={14} /></button>)}
        </div>
      </li>)}</ul>}
    {toggle.isPending && <p className="muted"><LoaderCircle className="spin" size={13} /> 正在保存…</p>}

    <h3 className="settings-group-title">发一句试试</h3>
    <p className="settings-hint">用一句话描述想要的样子。不选卡片时，助手会自己挑一张合适的。</p>
    <div className="cards-probe">
      <select aria-label="指定用哪张卡片" value={target} disabled={send.isPending}
        onChange={e => { setTarget(e.target.value); setSent(''); }}>
        <option value="">自动选一张</option>
        {items.filter(card => card.enabled).map(card => <option key={card.id} value={card.definition.name}>{card.definition.name}</option>)}
      </select>
      <input aria-label="描述你想看到的卡片" placeholder="例如：用卡片问我屋面防水要不要顺延"
        maxLength={500} value={probe} disabled={send.isPending}
        onChange={e => { setProbe(e.target.value); setSent(''); }}
        onKeyDown={e => { if (e.key === 'Enter' && probe.trim() && !send.isPending) send.mutate({ content: probe.trim(), card: target || undefined }); }} />
      <button type="button" className="sheet-primary compact" disabled={send.isPending || !probe.trim()} onClick={() => send.mutate({ content: probe.trim(), card: target || undefined })}>
        {send.isPending ? <><LoaderCircle className="spin" size={14} />发送中</> : '发送'}
      </button>
      {sent && <p className="cards-probe-sent" role="status">{sent}</p>}
    </div>
  </section>;
}
