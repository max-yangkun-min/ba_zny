import { useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '@blade-hq/ui/components/button';
import { ArrowUpRight, Check, LoaderCircle } from 'lucide-react';
import { api } from './api';
import { createRequestId } from './request-id';
import { AttachmentImage } from './AttachmentImage';
import { previewKind } from './preview-kind';
import type { Attachment } from '../shared/types';
import { extractBlockFormFields, type CardBadge, type CardBlock, type CardFile, type CardLayout, type MessageCard } from '../shared/cards';
import { extractTemplateFormFields, interpolateTemplate, parseCardTemplate, type TemplateNode } from '../shared/card-template';
import './cards.css';

/**
 * Card bodies come from a validated server-side schema, so this renders fixed
 * React nodes per layout instead of any markup supplied by a model.
 */
export function CardShell({ card, children, actions }: { card: MessageCard; children?: ReactNode; actions?: ReactNode }) {
  return <section className={`chat-card layout-${card.layout}`} aria-label={card.name}>
    <CardBody card={card} />
    {children && <div className="chat-card-body">{children}</div>}
    {actions}
  </section>;
}
/** The card shows its content only; `card.name` stays as the section label for
 * screen readers and never prints the card type into the conversation. */
export function MessageCard({ messageId, card, children, onOpenFile }: { messageId: string; card: MessageCard; children?: ReactNode; onOpenFile?: (file: Attachment) => void }) {
  const [pending, setPending] = useState<string | null>(null);
  const [answered, setAnswered] = useState(card.response);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>(() => ({ ...initialFormDefaults(card), ...(card.response?.values ?? {}) }));
  useEffect(() => {
    if (card.response) setAnswered(card.response);
  }, [card.response]);
  const collect = card.layout === 'collect';
  const templateForm = !!card.template && (() => { try { return extractTemplateFormFields(card.template).length > 0; } catch { return false; } })();
  const blockForm = card.layout === 'blocks' && extractBlockFormFields((card.data as { blocks?: CardBlock[] })?.blocks ?? []).length > 0;
  const hasForm = collect || templateForm || blockForm;
  const submitLabel = card.layout === 'blocks' ? ((card.data as { submitLabel?: string })?.submitLabel || '提交') : '提交';
  async function choose(actionId: string) {
    if (answered || pending) return;
    setPending(actionId); setError('');
    try {
      const withValues = hasForm && actionId === 'submit';
      const result = await api.answerCard.mutate({ messageId, actionId, requestId: createRequestId(), ...(withValues ? { values: draft } : {}) });
      const label = 'label' in result ? result.label : '';
      setAnswered({ actionId, label, messageId, answersAt: new Date().toISOString(), ...(withValues ? { values: draft } : {}) });
    } catch (e) { setError((e as Error).message); }
    finally { setPending(null); }
  }
  return <section className={`chat-card layout-${card.layout} ${answered ? 'answered' : ''}`} data-message-id={messageId} aria-label={card.name}>
    <CardBody card={card} onOpenFile={onOpenFile} values={answered?.values ?? draft} readOnly={!!answered} onValue={hasForm && !answered ? (key, value) => setDraft(current => ({ ...current, [key]: value })) : undefined} />
    {children && <div className="chat-card-body">{children}</div>}
    {hasForm ? (!answered && <div className="chat-card-actions">
      <Button type="button" className="chat-card-action" disabled={pending !== null} onClick={() => { void choose('submit'); }}>
        {pending ? <LoaderCircle className="spin" size={15} aria-hidden="true" /> : null}
        <span>{submitLabel}</span>
      </Button>
    </div>) : !!card.actions.length && <div className="chat-card-actions">
      {card.actions.map(action => {
        const selected = answered?.actionId === action.id;
        return <Button key={action.id} type="button" variant={selected ? 'outline' : 'default'} className={`chat-card-action ${selected ? 'selected' : ''}`}
          disabled={!!answered || pending !== null} aria-pressed={answered ? selected : undefined} onClick={() => { void choose(action.id); }}>
          {pending === action.id ? <LoaderCircle className="spin" size={15} aria-hidden="true" /> : selected ? <Check size={15} aria-hidden="true" /> : null}
          <span>{action.label}</span>
        </Button>;
      })}
    </div>}
    {answered && <output className="chat-card-status"><Check size={14} aria-hidden="true" /><span>{collect ? '已提交，助手会按这些信息继续' : `已发送：${answered.label}`}</span></output>}
    {error && <p className="chat-card-error" role="alert">{error}</p>}
  </section>;
}

function initialFormDefaults(card: MessageCard): Record<string, string> {
  const defaults: Record<string, string> = {};
  if (card.template) {
    try {
      const walk = (nodes: TemplateNode[]) => {
        for (const node of nodes) {
          if (['input', 'textarea', 'select', 'date'].includes(node.tag) && node.attrs.key && node.attrs.default) {
            defaults[node.attrs.key] = interpolateTemplate(node.attrs.default, card.data);
          } else if (node.tag === 'checkbox' && node.attrs.key && node.attrs.default === 'true') {
            defaults[node.attrs.key] = '是';
          }
          if (node.children.length) walk(node.children);
        }
      };
      walk(parseCardTemplate(card.template));
    } catch { /* ignore */ }
  } else if (card.layout === 'blocks') {
    const walk = (blocks: CardBlock[]) => {
      for (const block of blocks) {
        if (block.type === 'row' || block.type === 'column' || block.type === 'box') walk(block.children);
        else if ((block.type === 'input' || block.type === 'textarea' || block.type === 'select' || block.type === 'date') && block.defaultValue) {
          defaults[block.key] = block.defaultValue;
        } else if (block.type === 'checkbox' && block.defaultValue) {
          defaults[block.key] = '是';
        }
      }
    };
    walk((card.data as { blocks?: CardBlock[] })?.blocks ?? []);
  }
  return defaults;
}

function Badge({ value }: { value: CardBadge }) {
  return <span className={`chat-card-badge ${value}`}>{BADGE_LABELS[value]}</span>;
}
const BADGE_LABELS: Record<CardBadge, string> = { ok: '正常', warn: '注意', bad: '异常', accent: '进行中', neutral: '—' };

function CardBody({ card, onOpenFile, values, readOnly, onValue }: {
  card: MessageCard; onOpenFile?: (file: Attachment) => void;
  values?: Record<string, string>; readOnly?: boolean;
  onValue?: (key: string, value: string) => void;
}) {
  if (card.template) {
    try {
      const nodes = parseCardTemplate(card.template);
      if (nodes.length) {
        return <div className="chat-card-blocks">
          {nodes.map((node, index) => <TemplateNodeView key={index} node={node} card={card} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />)}
        </div>;
      }
    } catch {
      // Fall back to standard layout if template fails to parse.
    }
  }
  return <BuiltinLayoutBody card={card} layout={card.layout} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />;
}

function TemplateNodeView({ node, card, onOpenFile, values, readOnly, onValue }: {
  node: TemplateNode; card: MessageCard; onOpenFile?: (file: Attachment) => void;
  values?: Record<string, string>; readOnly?: boolean;
  onValue?: (key: string, value: string) => void;
}) {
  const data = card.data;
  const attr = (key: string, fallback = '') => interpolateTemplate(node.attrs[key] ?? fallback, data);
  const text = interpolateTemplate(node.text, data);
  const prefix = card.typeId ?? 'tpl';

  switch (node.tag) {
    case 'layout': {
      const target = (attr('name') || card.layout) as CardLayout;
      return <BuiltinLayoutBody card={card} layout={target} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />;
    }
    case 'divider': return <hr className="chat-card-block-divider" />;
    case 'row': return <div className={`chat-card-block-row gap-${attr('gap', 'md')} align-${attr('align', 'start')} ${attr('cols') ? `cols-${attr('cols')}` : ''}`}>
      {node.children.map((child, i) => <TemplateNodeView key={i} node={child} card={card} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'col':
    case 'column': return <div className={`chat-card-block-col gap-${attr('gap', 'sm')} align-${attr('align', 'start')}`}>
      {node.children.map((child, i) => <TemplateNodeView key={i} node={child} card={card} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'box': return <div className={`chat-card-block-box tone-${attr('tone', 'default')} gap-${attr('gap', 'sm')}`}>
      {attr('title') && <p className="chat-card-block-box-title">{attr('title')}</p>}
      {node.children.map((child, i) => <TemplateNodeView key={i} node={child} card={card} onOpenFile={onOpenFile} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'title': return <p className={`chat-card-block-title level-${attr('level', '2')}`}>{text}</p>;
    case 'text': return <p className={`chat-card-block-text tone-${attr('tone', 'default')} ${attr('emphasis') === 'strong' ? 'is-strong' : ''}`}>{text}</p>;
    case 'badge': return <span className={`chat-card-block-badge tone-${attr('tone', 'default')}`}>{text}</span>;
    case 'metric': return <div className={`chat-card-block-metric tone-${attr('tone', 'default')}`}>
      <span className="chat-card-metric-name">{attr('label')}</span>
      <span className="chat-card-metric-value"><strong>{attr('value')}</strong>{attr('unit') && <span className="chat-card-metric-unit"> {attr('unit')}</span>}</span>
      {attr('note') && <span className="chat-card-metric-note">{attr('note')}</span>}
    </div>;
    case 'kv': return <dl className="chat-card-block-kv"><div className="chat-card-block-kv-row"><dt>{attr('label')}</dt><dd className={`tone-${attr('tone', 'default')}`}>{attr('value')}</dd></div></dl>;
    case 'progress': {
      const value = Number(attr('value', '0')) || 0;
      const totalRaw = attr('total');
      const total = totalRaw ? (Number(totalRaw) || 100) : 100;
      const pct = Math.max(0, Math.min(100, (value / (total || 1)) * 100));
      return <div className={`chat-card-block-progress tone-${attr('tone', 'info')}`}>
        <div className="chat-card-block-progress-head"><span>{attr('label', '进度')}</span><span>{value}{totalRaw ? ` / ${totalRaw}` : '%'}</span></div>
        <div className="chat-card-block-progress-track"><i style={{ width: `${pct}%` }} /></div>
      </div>;
    }
    case 'input': {
      const key = attr('key');
      return <div className="chat-card-collect-field">
        <label htmlFor={`${prefix}-${key}`}>{attr('label')}{attr('required') === 'true' && <span aria-hidden="true"> *</span>}</label>
        <input id={`${prefix}-${key}`} type="text" value={values?.[key] ?? attr('default')} placeholder={attr('placeholder')} disabled={readOnly} onChange={e => onValue?.(key, e.target.value)} />
      </div>;
    }
    case 'textarea': {
      const key = attr('key');
      return <div className="chat-card-collect-field">
        <label htmlFor={`${prefix}-${key}`}>{attr('label')}{attr('required') === 'true' && <span aria-hidden="true"> *</span>}</label>
        <textarea id={`${prefix}-${key}`} rows={2} value={values?.[key] ?? attr('default')} placeholder={attr('placeholder')} disabled={readOnly} onChange={e => onValue?.(key, e.target.value)} />
      </div>;
    }
    case 'select': {
      const key = attr('key');
      const options = attr('options').split(',').map(s => s.trim()).filter(Boolean);
      return <div className="chat-card-collect-field">
        <label htmlFor={`${prefix}-${key}`}>{attr('label')}{attr('required') === 'true' && <span aria-hidden="true"> *</span>}</label>
        <select id={`${prefix}-${key}`} value={values?.[key] ?? attr('default')} disabled={readOnly} onChange={e => onValue?.(key, e.target.value)}>
          <option value="">请选择</option>
          {options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      </div>;
    }
    case 'checkbox': {
      const key = attr('key');
      return <label className="chat-card-block-checkbox">
        <input type="checkbox" checked={(values?.[key] ?? '') === '是'} disabled={readOnly} onChange={e => onValue?.(key, e.target.checked ? '是' : '')} />
        <span>{attr('label')}{attr('required') === 'true' && <span aria-hidden="true"> *</span>}</span>
      </label>;
    }
    case 'date': {
      const key = attr('key');
      return <div className="chat-card-collect-field">
        <label htmlFor={`${prefix}-${key}`}>{attr('label')}{attr('required') === 'true' && <span aria-hidden="true"> *</span>}</label>
        <input id={`${prefix}-${key}`} type="date" value={values?.[key] ?? attr('default')} disabled={readOnly} onChange={e => onValue?.(key, e.target.value)} />
      </div>;
    }
    default: return null;
  }
}

function BuiltinLayoutBody({ card, layout, onOpenFile, values, readOnly, onValue }: {
  card: MessageCard; layout: CardLayout; onOpenFile?: (file: Attachment) => void;
  values?: Record<string, string>; readOnly?: boolean;
  onValue?: (key: string, value: string) => void;
}) {
  const data = card.data as Record<string, any>;
  switch (layout) {
    case 'decision': return <ol className="chat-card-decisions">{(data.items ?? []).map((item: any, index: number) => <li key={index}>
      <span className="chat-card-index" aria-hidden="true">{index + 1}</span>
      <div><strong>{item.title}</strong>{item.detail && <p>{item.detail}</p>}<CardFileView file={item.file} onOpenFile={onOpenFile} /></div>
      {item.badge && <Badge value={item.badge} />}
    </li>)}</ol>;
    case 'steps': return <ul className="chat-card-steps">{(data.steps ?? []).map((step: any, index: number) => <li key={index} className={step.status}>
      <span className="chat-card-step-name">{step.name}</span>
      <span className="chat-card-step-state"><Badge value={step.status === 'done' ? 'ok' : step.status === 'failed' ? 'bad' : step.status === 'running' ? 'accent' : 'neutral'} /></span>
      {step.detail && <span className="chat-card-step-detail">{step.detail}</span>}
    </li>)}</ul>;
    case 'table': return <div className="chat-card-table-wrap"><table className="chat-card-table">
      <thead><tr>{(data.columns ?? []).map((column: string, index: number) => <th key={index} scope="col">{column}</th>)}</tr></thead>
      <tbody>{(data.rows ?? []).map((row: string[], rowIndex: number) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody>
    </table></div>;
    case 'metrics': return <div className="chat-card-metrics">{(data.items ?? []).map((item: any, index: number) => <div key={index} className="chat-card-metric">
      <p className="chat-card-metric-name">{item.name}</p>
      <p className="chat-card-metric-value"><strong>{item.value}</strong>{item.total !== undefined && <span> / {item.total}</span>}{item.unit && <span className="chat-card-metric-unit"> {item.unit}</span>}</p>
      {!!item.segments?.length && <div className="chat-card-segments" aria-hidden="true">{item.segments.map((segment: any, segmentIndex: number) => <i key={segmentIndex} className={segment.badge ?? 'accent'} style={{ flex: Math.max(segment.value, 0) || 1 }} title={`${segment.label} ${segment.value}`} />)}</div>}
      {!!item.segments?.length && <p className="chat-card-legend">{item.segments.map((segment: any) => `${segment.label} ${segment.value}`).join(' · ')}</p>}
      {item.note && <p className="chat-card-metric-note">{item.note}</p>}
    </div>)}</div>;
    case 'timeline': return <ul className="chat-card-timeline">{(data.entries ?? []).map((entry: any, index: number) => <li key={index}>
      {entry.time && <time>{entry.time}</time>}
      {entry.category && <span className="chat-card-entry-category">{entry.category}</span>}
      <span className="chat-card-entry-text">{entry.text}</span>
      {entry.badge && <Badge value={entry.badge} />}
      <CardFileView file={entry.file} onOpenFile={onOpenFile} />
    </li>)}</ul>;
    case 'brief': return <div className="chat-card-brief">
      <p className="chat-card-brief-text">{data.text}</p>
      <CardFileView file={data.file} onOpenFile={onOpenFile} />
    </div>;
    case 'collect': return <div className="chat-card-collect">
      {data.intro && <p className="chat-card-collect-intro">{data.intro}</p>}
      <dl className="chat-card-collect-fields">{(data.fields ?? []).map((field: any) => <div key={field.key} className="chat-card-collect-field">
        <dt><label htmlFor={`${card.typeId ?? 'collect'}-${field.key}`}>{field.label}{field.required && <span aria-hidden="true"> *</span>}</label></dt>
        <dd>{field.multiline
          ? <textarea id={`${card.typeId ?? 'collect'}-${field.key}`} rows={2} value={values?.[field.key] ?? ''} placeholder={field.placeholder}
            disabled={readOnly} onChange={event => onValue?.(field.key, event.target.value)} />
          : <input id={`${card.typeId ?? 'collect'}-${field.key}`} type="text" value={values?.[field.key] ?? ''} placeholder={field.placeholder}
            disabled={readOnly} onChange={event => onValue?.(field.key, event.target.value)} />}</dd>
      </div>)}</dl>
    </div>;
    case 'blocks': return <div className="chat-card-blocks">
      {(data.blocks ?? []).map((block: CardBlock, index: number) => <BlockNode key={index} block={block} prefix={card.typeId ?? 'blocks'} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    default: return null;
  }
}

function BlockNode({ block, prefix, values, readOnly, onValue }: {
  block: CardBlock; prefix: string;
  values?: Record<string, string>; readOnly?: boolean;
  onValue?: (key: string, value: string) => void;
}) {
  switch (block.type) {
    case 'divider': return <hr className="chat-card-block-divider" />;
    case 'row': return <div className={`chat-card-block-row gap-${block.gap ?? 'md'} align-${block.align ?? 'start'} ${block.columns ? `cols-${block.columns}` : ''}`}>
      {block.children.map((child, i) => <BlockNode key={i} block={child} prefix={prefix} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'column': return <div className={`chat-card-block-col gap-${block.gap ?? 'sm'} align-${block.align ?? 'start'}`}>
      {block.children.map((child, i) => <BlockNode key={i} block={child} prefix={prefix} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'box': return <div className={`chat-card-block-box tone-${block.tone ?? 'default'} gap-${block.gap ?? 'sm'}`}>
      {block.title && <p className="chat-card-block-box-title">{block.title}</p>}
      {block.children.map((child, i) => <BlockNode key={i} block={child} prefix={prefix} values={values} readOnly={readOnly} onValue={onValue} />)}
    </div>;
    case 'title': return <p className={`chat-card-block-title level-${block.level ?? 2}`}>{block.text}</p>;
    case 'text': return <p className={`chat-card-block-text tone-${block.tone ?? 'default'} ${block.emphasis === 'strong' ? 'is-strong' : ''}`}>{block.text}</p>;
    case 'badge': return <span className={`chat-card-block-badge tone-${block.tone ?? 'default'}`}>{block.text}</span>;
    case 'metric': return <div className={`chat-card-block-metric tone-${block.tone ?? 'default'}`}>
      <span className="chat-card-metric-name">{block.label}</span>
      <span className="chat-card-metric-value"><strong>{block.value}</strong>{block.unit && <span className="chat-card-metric-unit"> {block.unit}</span>}</span>
      {block.note && <span className="chat-card-metric-note">{block.note}</span>}
    </div>;
    case 'kv': return <dl className="chat-card-block-kv">{block.items.map((item, i) => <div key={i} className="chat-card-block-kv-row">
      <dt>{item.label}</dt><dd className={`tone-${item.tone ?? 'default'}`}>{item.value}</dd>
    </div>)}</dl>;
    case 'progress': {
      const total = block.total ?? 100;
      const pct = Math.max(0, Math.min(100, (block.value / (total || 1)) * 100));
      return <div className={`chat-card-block-progress tone-${block.tone ?? 'info'}`}>
        <div className="chat-card-block-progress-head"><span>{block.label || '进度'}</span><span>{block.value}{block.total !== undefined ? ` / ${block.total}` : '%'}</span></div>
        <div className="chat-card-block-progress-track"><i style={{ width: `${pct}%` }} /></div>
      </div>;
    }
    case 'table': return <div className="chat-card-table-wrap"><table className="chat-card-table">
      <thead><tr>{block.columns.map((column, i) => <th key={i} scope="col">{column}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cell}</td>)}</tr>)}</tbody>
    </table></div>;
    case 'input': return <div className="chat-card-collect-field">
      <label htmlFor={`${prefix}-${block.key}`}>{block.label}{block.required && <span aria-hidden="true"> *</span>}</label>
      <input id={`${prefix}-${block.key}`} type="text" value={values?.[block.key] ?? block.defaultValue ?? ''} placeholder={block.placeholder} disabled={readOnly} onChange={e => onValue?.(block.key, e.target.value)} />
    </div>;
    case 'textarea': return <div className="chat-card-collect-field">
      <label htmlFor={`${prefix}-${block.key}`}>{block.label}{block.required && <span aria-hidden="true"> *</span>}</label>
      <textarea id={`${prefix}-${block.key}`} rows={2} value={values?.[block.key] ?? block.defaultValue ?? ''} placeholder={block.placeholder} disabled={readOnly} onChange={e => onValue?.(block.key, e.target.value)} />
    </div>;
    case 'select': return <div className="chat-card-collect-field">
      <label htmlFor={`${prefix}-${block.key}`}>{block.label}{block.required && <span aria-hidden="true"> *</span>}</label>
      <select id={`${prefix}-${block.key}`} value={values?.[block.key] ?? block.defaultValue ?? ''} disabled={readOnly} onChange={e => onValue?.(block.key, e.target.value)}>
        <option value="">请选择</option>
        {block.options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
      </select>
    </div>;
    case 'checkbox': return <label className="chat-card-block-checkbox">
      <input type="checkbox" checked={(values?.[block.key] ?? (block.defaultValue ? '是' : '')) === '是'} disabled={readOnly} onChange={e => onValue?.(block.key, e.target.checked ? '是' : '')} />
      <span>{block.label}{block.required && <span aria-hidden="true"> *</span>}</span>
    </label>;
    case 'date': return <div className="chat-card-collect-field">
      <label htmlFor={`${prefix}-${block.key}`}>{block.label}{block.required && <span aria-hidden="true"> *</span>}</label>
      <input id={`${prefix}-${block.key}`} type="date" value={values?.[block.key] ?? block.defaultValue ?? ''} disabled={readOnly} onChange={e => onValue?.(block.key, e.target.value)} />
    </div>;
  }
}

/**
 * Attachments are shown the way the chat shows files: pictures inline behind a
 * larger view, everything else as one row that opens the preview panel. Cards
 * only ever carry a file id, never a URL or a workspace path.
 */
function CardFileView({ file, onOpenFile }: { file?: CardFile; onOpenFile?: (file: Attachment) => void }) {
  if (!file) return null;
  // Metadata is filled by the server; an older snapshot may only carry the id.
  const name = file.name ?? '附件';
  const attachment: Attachment = { id: file.id, name, mime: file.mime ?? '', size: file.size ?? 0 };
  const image = previewKind(attachment) === 'image';
  if (image) return <button type="button" className="chat-card-image"
    aria-label={`查看大图 ${name}`} disabled={!onOpenFile}
    onClick={() => onOpenFile?.(attachment)}>
    <AttachmentImage file={attachment} />
  </button>;
  return <button type="button" className="chat-card-file"
    aria-label={`预览附件 ${name}`} disabled={!onOpenFile}
    onClick={() => onOpenFile?.(attachment)}>
    <span className="chat-card-file-badge" aria-hidden="true">{name.split('.').pop()?.slice(0, 5).toUpperCase() || 'FILE'}</span>
    <span className="chat-card-file-text"><strong title={name}>{name}</strong><small>{formatSize(attachment.size)} · 点击预览</small></span>
    <ArrowUpRight size={15} aria-hidden="true" />
  </button>;
}

function formatSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }
