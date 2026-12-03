import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, LoaderCircle, Search } from 'lucide-react';
import { api } from './api';
import { CardThumb } from './CardThumb';
import { CARD_CATEGORIES, CARD_CATEGORY_LABELS, type CardCategory, type CardDefinition } from '../shared/cards';

export const MARKET_PATH = '/cards/market';

type MarketCard = {
  key: string; category: CardCategory; definition: CardDefinition;
  id: string | null; installed: boolean; enabled: boolean;
};

const LAYOUT_LABELS: Record<string, string> = {
  decision: '决策', steps: '进度', table: '清单', metrics: '指标', timeline: '记录', brief: '图文', collect: '收集',
};

/**
 * A full page, not a dialog: the market is browsed like a catalogue, and a
 * dialog in the settings sheet would be cramped and easy to close by accident.
 * Installing only decides what the assistant may reach for; it never edits a
 * built-in card.
 */
export function CardMarket({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const [category, setCategory] = useState<CardCategory | 'all'>('all');
  const [search, setSearch] = useState('');
  const [pendingKey, setPendingKey] = useState('');
  const [note, setNote] = useState('');
  const market = useQuery({ queryKey: ['cardMarket'], queryFn: () => api.cardMarket.query() });

  useEffect(() => { setNote(''); }, [category, search]);

  const install = useMutation({
    mutationFn: (key: string) => api.cardInstall.mutate({ key }),
    onMutate: (key) => { setPendingKey(key); setNote(''); },
    onSuccess: (_result, key) => { setNote(`已安装「${market.data?.find(card => card.key === key)?.definition.name ?? key}」`); },
    onSettled: () => {
      setPendingKey('');
      void client.invalidateQueries({ queryKey: ['cardMarket'] });
      void client.invalidateQueries({ queryKey: ['cards'] });
    },
    onError: (error) => setNote(error.message),
  });
  const uninstall = useMutation({
    mutationFn: (key: string) => api.cardUninstall.mutate({ key }),
    onMutate: (key) => { setPendingKey(key); setNote(''); },
    onSuccess: (_result, key) => { setNote(`已卸载「${market.data?.find(card => card.key === key)?.definition.name ?? key}」，已发布的消息照常显示`); },
    onSettled: () => {
      setPendingKey('');
      void client.invalidateQueries({ queryKey: ['cardMarket'] });
      void client.invalidateQueries({ queryKey: ['cards'] });
    },
    onError: (error) => setNote(error.message),
  });

  const cards = useMemo(() => {
    const all = (market.data ?? []) as MarketCard[];
    const keyword = search.trim().toLowerCase();
    return all.filter(card =>
      (category === 'all' || card.category === category) &&
      (!keyword || `${card.definition.name} ${card.definition.description} ${card.definition.trigger}`.toLowerCase().includes(keyword)));
  }, [market.data, category, search]);

  const installed = cards.filter(card => card.installed).length;

  return <div className="card-market">
    <header className="card-market-head">
      <button type="button" className="card-market-back" onClick={onClose}><ArrowLeft size={17} aria-hidden="true" />返回</button>
      <div className="card-market-title">
        <h1>卡片市场</h1>
        <p>挑几张适合你工作的卡片。装上之后，助手在合适的时候会用它们来问你、汇报进度或整理事情。</p>
      </div>
      <div className="card-market-search">
        <Search size={15} aria-hidden="true" />
        <input aria-label="搜索卡片" placeholder="搜索卡片" value={search} onChange={event => setSearch(event.target.value)} />
      </div>
    </header>

    <nav className="card-market-tabs" aria-label="卡片分类">
      <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>全部</button>
      {CARD_CATEGORIES.map(key => <button key={key} type="button" aria-pressed={category === key} onClick={() => setCategory(key)}>
        {CARD_CATEGORY_LABELS[key]}
      </button>)}
    </nav>

    {note && <p className="card-market-note" role="status">{note}</p>}

    {market.isPending ? <p className="card-market-empty"><LoaderCircle className="spin" size={18} /> 正在读取卡片…</p>
      : market.error ? <p className="card-market-empty">读取失败，请重试</p>
      : !cards.length ? <p className="card-market-empty">没有找到匹配的卡片，换个词试试。</p>
      : <>
        <p className="card-market-count">{category === 'all' ? '全部' : CARD_CATEGORY_LABELS[category]} · 共 {cards.length} 张，已装 {installed} 张</p>
        <ul className="card-market-grid">{cards.map(card => {
          const busy = pendingKey === card.key;
          return <li key={card.key} className={`card-market-item ${card.installed ? 'installed' : 'available'}`}>
            <div className="card-market-item-top">
              <CardThumb card={card} />
              <div className="card-market-item-title">
                <strong>{card.definition.name}</strong>
                <span className="card-market-item-meta">{LAYOUT_LABELS[card.definition.layout] ?? card.definition.layout} · {CARD_CATEGORY_LABELS[card.category]}</span>
              </div>
              {card.installed && <span className="card-market-badge"><Check size={12} aria-hidden="true" />已安装</span>}
            </div>
            <p className="card-market-item-desc">{card.definition.description}</p>
            <p className="card-market-item-when">用的时候：{card.definition.trigger}</p>
            <div className="card-market-item-actions">
              {card.installed
                ? <button type="button" className="card-market-uninstall" disabled={busy}
                    onClick={() => uninstall.mutate(card.key)}>
                    {busy ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}卸载
                  </button>
                : <button type="button" className="sheet-primary compact" disabled={busy}
                    onClick={() => install.mutate(card.key)}>
                    {busy ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}安装
                  </button>}
              {card.installed && !card.enabled && <span className="card-market-item-state">已停用，可在设置里启用</span>}
            </div>
          </li>;
        })}</ul>
      </>}
  </div>;
}
