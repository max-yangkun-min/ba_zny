import { useState } from 'react';
import { ModPageHeader } from './PageHeader';
import { modSurfaceStyle } from './themes';
import type { RuntimeItemView, WorkbenchModProps } from './types';

const pendingLabel = (pending: RuntimeItemView['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';
const dayKey = (value: string | null) => {
  if (!value) return '';
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

/** 到期日历：按截止日期做月历热力，没有截止日的任务进入未排期。 */
export function CalendarMod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  const today = new Date();
  const [monthOffset, setMonthOffset] = useState(0);
  const base = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const year = base.getFullYear();
  const month = base.getMonth();
  const first = new Date(year, month, 1);
  const start = new Date(first);
  start.setDate(first.getDate() - ((first.getDay() + 6) % 7));
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    return date;
  });
  const scheduled = items.filter(item => item.dueAt);
  const unscheduled = items.filter(item => !item.dueAt);
  const byDay = new Map<string, RuntimeItemView[]>();
  for (const item of scheduled) {
    const key = dayKey(item.dueAt);
    const list = byDay.get(key) ?? [];
    list.push(item);
    byDay.set(key, list);
  }
  const todayKey = dayKey(today.toISOString());
  return (
    <div className="mod-calendar" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="calendar" />
      <div className="calendar-toolbar">
        <div className="calendar-month"><b>{year}年{month + 1}月</b><span>{scheduled.length} 个有截止日 · {unscheduled.length} 个未排期</span></div>
        <div className="calendar-nav"><button type="button" onClick={() => setMonthOffset(value => value - 1)} aria-label="上个月">‹</button><button type="button" onClick={() => setMonthOffset(0)}>今天</button><button type="button" onClick={() => setMonthOffset(value => value + 1)} aria-label="下个月">›</button></div>
      </div>
      <div className="calendar-body">
        <div className="calendar-grid">
          {['一', '二', '三', '四', '五', '六', '日'].map(day => <div className="calendar-week" key={day}>周{day}</div>)}
          {days.map(date => {
            const key = dayKey(date.toISOString());
            const list = byDay.get(key) ?? [];
            const isCurrentMonth = date.getMonth() === month;
            const overdue = key < todayKey && list.length > 0;
            return (
              <div className={`calendar-day${isCurrentMonth ? '' : ' outside'}${key === todayKey ? ' today' : ''}${overdue ? ' overdue' : ''} heat-${Math.min(4, list.length)}`} key={key}>
                <span className="calendar-date">{date.getDate()}</span>
                {list.slice(0, 2).map(item => <button className={`calendar-chip ${item.pending.kind}`} key={item.id} onClick={() => onOpen(item.id)} title={`${item.title} · ${pendingLabel(item.pending)}`}>{item.title}</button>)}
                {list.length > 2 ? <span className="calendar-more">+{list.length - 2}</span> : null}
              </div>
            );
          })}
        </div>
        <aside className="calendar-aside">
          <div className="calendar-legend"><span><i className="heat-dot" />有截止日</span><span><i className="heat-dot overdue" />已逾期</span></div>
          <b>未排期 {unscheduled.length}</b>
          <div className="calendar-unscheduled">
            {unscheduled.map(item => <button key={item.id} onClick={() => onOpen(item.id)}><span>{item.issueKey}</span><b>{item.title}</b><small>{item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '未分配'}</small></button>)}
            {!unscheduled.length ? <p>所有任务都已排期。</p> : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
