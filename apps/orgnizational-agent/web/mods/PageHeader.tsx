import type { WorkbenchPageInfo } from './types';

export type ModPageVariant = 'board' | 'list' | 'jira' | 'text' | 'icons' | 'simple' | 'matrix' | 'calendar' | 'andon';

/** 页面头部由 Mod 选择版式；标题字号、统计形态和信息层级都不同。 */
export function ModPageHeader({ page, variant = 'board' }: { page?: WorkbenchPageInfo; variant?: ModPageVariant }) {
  if (!page) return null;
  const stats = [
    { key: 'agent', label: '助手在办', value: page.counts.agent },
    { key: 'self', label: '轮到你', value: page.counts.self },
    { key: 'external', label: '等对方', value: page.counts.external },
  ];
  return (
    <header className={`mod-page-hd mod-page-hd-${variant}`}>
      <div className="mod-page-title">
        <h1>{page.workbenchName}</h1>
        <p>{page.position} · v{page.version} · {page.total} 个事项在流程里</p>
      </div>
      {variant === 'text' ? (
        <div className="mod-page-text-stats">
          {stats.map(item => <span key={item.key}>{item.label} <b>{String(item.value).padStart(2, '0')}</b></span>)}
        </div>
      ) : (
        <div className="mod-page-stats">
          {stats.map(item => <span className={`mod-page-stat ${item.key}`} key={item.key}><b>{item.value}</b><em>{item.label}</em></span>)}
        </div>
      )}
    </header>
  );
}
