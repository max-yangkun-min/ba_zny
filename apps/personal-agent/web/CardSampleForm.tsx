import { useRef, useState } from 'react';
import { Button } from '@blade-hq/ui/components/button';
import { ImagePlus, LoaderCircle, Plus, X } from 'lucide-react';
import { request } from './api';
import { CARD_BADGES, type CardBadge, type CardFile, type CardLayout } from '../shared/cards';
import type { Attachment } from '../shared/types';

/**
 * One editor per layout, so editing a sample is filling boxes instead of
 * writing JSON. Rows are added and removed in place; anything the layout does
 * not carry simply has no field.
 */

export type SampleValue = Record<string, unknown>;

const BADGE_LABELS: Record<CardBadge, string> = { ok: '正常', warn: '注意', bad: '异常', accent: '进行中', neutral: '无标记' };
const STEP_LABELS: Record<string, string> = { pending: '排队', running: '进行中', done: '完成', failed: '未完成' };

export function blankSample(layout: CardLayout): SampleValue {
  switch (layout) {
    case 'decision': return { items: [{ title: '' }] };
    case 'steps': return { steps: [{ name: '', status: 'pending' }] };
    case 'table': return { columns: ['第一列', '第二列'], rows: [['', '']] };
    case 'metrics': return { items: [{ name: '', value: 0 }] };
    case 'timeline': return { entries: [{ text: '' }] };
    case 'brief': return { text: '' };
    case 'collect': return { intro: '', fields: [{ key: 'name', label: '第一项' }] };
    case 'blocks': return { blocks: [{ type: 'title', text: '示例标题', level: 2 }, { type: 'text', text: '' }] };
  }
}

const rows = (value: unknown, key: string): SampleValue[] => {
  const list = (value as SampleValue | undefined)?.[key];
  return Array.isArray(list) ? list as SampleValue[] : [];
};

function Field({ label, value, onChange, placeholder, type = 'text', width }: {
  label: string; value: string; onChange: (value: string) => void; placeholder?: string;
  type?: 'text' | 'number'; width?: 'narrow' | 'wide';
}) {
  return <label className={`card-field ${width ? `is-${width}` : ''}`}>
    <span>{label}</span>
    <input type={type} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
  </label>;
}

function Select({ label, value, options, onChange }: {
  label: string; value: string; options: Record<string, string>; onChange: (value: string) => void;
}) {
  return <label className="card-field is-narrow">
    <span>{label}</span>
    <select value={value} onChange={e => onChange(e.target.value)}>
      {Object.entries(options).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
    </select>
  </label>;
}

function RowShell({ children, onRemove }: { children: React.ReactNode; onRemove: () => void }) {
  return <div className="card-form-row">
    <div className="card-form-row-fields">{children}</div>
    <button type="button" className="cards-delete" aria-label="删除这一条" onClick={onRemove}><X size={13} /></button>
  </div>;
}

/**
 * Sample data is preview material, so the picture is uploaded the same way a
 * chat attachment is and only its file id is kept in the sample.
 */
function FilePicker({ file, onChange, onError }: { file?: CardFile; onChange: (file: CardFile | undefined) => void; onError: (message: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return <div className="card-field is-wide">
    <span>配图或文件</span>
    {file
      ? <div className="card-form-file">
        <strong title={file.name}>{file.name ?? '附件'}</strong>
        <button type="button" className="cards-link" onClick={() => onChange(undefined)}>换一个</button>
      </div>
      : <Button type="button" variant="outline" size="sm" className="card-form-add" disabled={busy}
          onClick={() => input.current?.click()}>
        {busy ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : <ImagePlus size={13} aria-hidden="true" />}
        {busy ? '上传中…' : '选一张图或一个文件'}
      </Button>}
    <input ref={input} type="file" hidden onChange={async event => {
      const picked = event.target.files?.[0];
      event.target.value = '';
      if (!picked) return;
      if (picked.size > 20 * 1024 * 1024) { onError('文件不能超过 20 MB'); return; }
      setBusy(true);
      try {
        const body = new FormData(); body.append('file', picked);
        onChange(await request<Attachment>('/api/files', { method: 'POST', body }));
      } catch (error) { onError((error as Error).message); }
      finally { setBusy(false); }
    }} />
  </div>;
}

function AddRow({ onClick, label }: { onClick: () => void; label: string }) {
  return <Button type="button" variant="outline" size="sm" className="card-form-add" onClick={onClick}>
    <Plus size={13} aria-hidden="true" />{label}
  </Button>;
}

export function SampleForm({ layout, value, onChange, onError = () => {} }: {
  layout: CardLayout; value: SampleValue;
  onChange: (value: SampleValue) => void; onError?: (message: string) => void;
}) {
  const patch = (key: string, next: unknown) => onChange({ ...value, [key]: next });
  // A card sample keeps the attachment in the same place the assistant writes it:
  // beside the item (or the whole brief), never in a separate index table.
  const filePicker = (file: CardFile | undefined, onChange: (file: CardFile | undefined) => void) =>
    <FilePicker file={file} onChange={onChange} onError={onError} />;

  if (layout === 'decision') {
    const items = rows(value, 'items');
    const set = (index: number, field: string, text: string) => patch('items', items.map((item, i) => i === index ? { ...item, [field]: text || undefined } : item));
    return <>
      {items.map((item, index) => <RowShell key={index} onRemove={() => patch('items', items.filter((_, i) => i !== index))}>
        <Field label="这件事" value={String(item.title ?? '')} placeholder="例如：营房屋面防水建议顺延" onChange={text => set(index, 'title', text)} width="wide" />
        <Field label="说明" value={String(item.detail ?? '')} placeholder="例如：明后天有雨" onChange={text => set(index, 'detail', text)} width="wide" />
        <Select label="标记" value={String(item.badge ?? 'neutral')} options={BADGE_LABELS} onChange={text => set(index, 'badge', text === 'neutral' ? '' : text)} />
        {filePicker(item.file as CardFile | undefined, file => patch('items', items.map((entry, i) => i === index ? { ...entry, file } : entry)))}
      </RowShell>)}
      <AddRow label="再加一件事" onClick={() => patch('items', [...items, { title: '' }])} />
    </>;
  }

  if (layout === 'steps') {
    const steps = rows(value, 'steps');
    const set = (index: number, field: string, text: string) => patch('steps', steps.map((step, i) => i === index ? { ...step, [field]: field === 'status' ? text : (text || undefined) } : step));
    return <>
      {steps.map((step, index) => <RowShell key={index} onRemove={() => patch('steps', steps.filter((_, i) => i !== index))}>
        <Field label="这一步" value={String(step.name ?? '')} placeholder="例如：汇总施工日志" onChange={text => set(index, 'name', text)} width="wide" />
        <Select label="状态" value={String(step.status ?? 'pending')} options={STEP_LABELS} onChange={text => set(index, 'status', text)} />
        <Field label="说明" value={String(step.detail ?? '')} onChange={text => set(index, 'detail', text)} width="wide" />
      </RowShell>)}
      <AddRow label="再加一步" onClick={() => patch('steps', [...steps, { name: '', status: 'pending' }])} />
    </>;
  }

  if (layout === 'table') {
    const columns = Array.isArray(value.columns) ? value.columns as string[] : [];
    const tableRows = Array.isArray(value.rows) ? value.rows as string[][] : [];
    const setColumn = (index: number, text: string) => {
      const next = columns.map((column, i) => i === index ? text : column);
      patch('columns', next);
    };
    const setCell = (rowIndex: number, columnIndex: number, text: string) => {
      patch('rows', tableRows.map((row, i) => {
        if (i !== rowIndex) return row;
        const next = [...row]; next[columnIndex] = text; return next;
      }));
    };
    return <>
      <div className="card-form-columns">
        {columns.map((column, index) => <span key={index} className="card-form-column">
          <input aria-label={`第 ${index + 1} 列的名字`} value={column} placeholder="列名" onChange={e => setColumn(index, e.target.value)} />
          {columns.length > 1 && <button type="button" className="cards-delete" aria-label={`删除第 ${index + 1} 列`} onClick={() => {
            patch('columns', columns.filter((_, i) => i !== index));
            patch('rows', tableRows.map(row => row.filter((_, i) => i !== index)));
          }}><X size={12} /></button>}
        </span>)}
        {columns.length < 8 && <AddRow label="加一列" onClick={() => {
          patch('columns', [...columns, `第 ${columns.length + 1} 列`]);
          patch('rows', tableRows.map(row => [...row, '']));
        }} />}
      </div>
      {tableRows.map((row, rowIndex) => <RowShell key={rowIndex} onRemove={() => patch('rows', tableRows.filter((_, i) => i !== rowIndex))}>
        {columns.map((column, columnIndex) => <Field key={columnIndex} label={column || `第 ${columnIndex + 1} 列`} value={row[columnIndex] ?? ''}
          onChange={text => setCell(rowIndex, columnIndex, text)} />)}
      </RowShell>)}
      <AddRow label="再加一行" onClick={() => patch('rows', [...tableRows, columns.map(() => '')])} />
    </>;
  }

  if (layout === 'metrics') {
    const items = rows(value, 'items');
    const set = (index: number, field: string, text: string) => patch('items', items.map((item, i) => i === index ? { ...item, [field]: field === 'value' || field === 'total' ? (text === '' ? undefined : Number(text)) : (text || undefined) } : item));
    return <>
      {items.map((item, index) => <RowShell key={index} onRemove={() => patch('items', items.filter((_, i) => i !== index))}>
        <Field label="指标名" value={String(item.name ?? '')} placeholder="例如：车辆" onChange={text => set(index, 'name', text)} width="wide" />
        <Field label="数值" type="number" value={item.value === undefined ? '' : String(item.value)} onChange={text => set(index, 'value', text)} width="narrow" />
        <Field label="总数" type="number" value={item.total === undefined ? '' : String(item.total)} onChange={text => set(index, 'total', text)} width="narrow" />
        <Field label="单位" value={String(item.unit ?? '')} placeholder="例如：辆可用" onChange={text => set(index, 'unit', text)} width="narrow" />
        <Field label="说明" value={String(item.note ?? '')} onChange={text => set(index, 'note', text)} width="wide" />
      </RowShell>)}
      <AddRow label="再加一项" onClick={() => patch('items', [...items, { name: '', value: 0 }])} />
    </>;
  }

  if (layout === 'brief') return <>
    <label className="card-field is-wide">
      <span>说明</span>
      <textarea value={String(value.text ?? '')} placeholder="这里写一段说明"
        onChange={event => onChange({ ...value, text: event.target.value })} />
    </label>
    {filePicker(value.file as CardFile | undefined, file => patch('file', file))}
  </>;

  if (layout === 'collect') {
    const fields = rows(value, 'fields');
    const setField = (index: number, patchValue: SampleValue) => patch('fields', fields.map((field, i) => i === index ? { ...field, ...patchValue } : field));
    return <>
      <label className="card-field is-wide">
        <span>开头说明</span>
        <input value={String(value.intro ?? '')} placeholder="为什么需要这些信息" onChange={event => patch('intro', event.target.value || undefined)} />
      </label>
      {fields.map((field, index) => <RowShell key={index} onRemove={() => patch('fields', fields.filter((_, i) => i !== index))}>
        <Field label="填什么" value={String(field.label ?? '')} placeholder="例如：车牌号" onChange={text => setField(index, { label: text || undefined })} width="wide" />
        <Field label="提示文字" value={String(field.placeholder ?? '')} placeholder="例如：京A12345" onChange={text => setField(index, { placeholder: text || undefined })} width="wide" />
      </RowShell>)}
      {fields.length < 8 && <AddRow label="再加一项" onClick={() => patch('fields', [...fields, { key: `field_${fields.length + 1}`, label: '' }])} />}
    </>;
  }

  const entries = rows(value, 'entries');
  const set = (index: number, field: string, text: string) => patch('entries', entries.map((entry, i) => i === index ? { ...entry, [field]: field === 'badge' ? (text === 'neutral' ? undefined : text) : (text || undefined) } : entry));
  return <>
    {entries.map((entry, index) => <RowShell key={index} onRemove={() => patch('entries', entries.filter((_, i) => i !== index))}>
      <Field label="时间" value={String(entry.time ?? '')} placeholder="例如：22:00" onChange={text => set(index, 'time', text)} width="narrow" />
      <Field label="分类" value={String(entry.category ?? '')} placeholder="例如：汇总" onChange={text => set(index, 'category', text)} width="narrow" />
      <Field label="内容" value={String(entry.text ?? '')} placeholder="这里写一条记录" onChange={text => set(index, 'text', text)} width="wide" />
      <Select label="标记" value={String(entry.badge ?? 'neutral')} options={BADGE_LABELS} onChange={text => set(index, 'badge', text)} />
    </RowShell>)}
    <AddRow label="再加一条" onClick={() => patch('entries', [...entries, { text: '' }])} />
  </>;
}

export { CARD_BADGES };
