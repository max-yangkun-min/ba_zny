import type { PropsWithChildren } from 'react';
import type { Connector } from '../server/connectors';

const statuses: Record<string, string> = { connected: '已连接', disconnected: '未连接', auth_required: '需要登录', error: '连接异常' };
export const connectorStatusLabel = (status: string) => statuses[status] ?? '状态待确认';
export const connectorSourceLabel = (source: string) => ({ personal: '个人连接器', builtin: '内置连接器' })[source] ?? '应用连接器';

export function ConnectorIcon({ connector, large = false }: { connector: Connector; large?: boolean }) {
  const logos: Record<string, string> = {
    'connector.builtin.qq-mail': '/connector-logos/qq-mail.ico',
    'connector.builtin.netease-mail': '/connector-logos/netease-mail.png',
    'connector.builtin.feishu': '/connector-logos/feishu.svg',
  };
  const packageIcon = connector.icon && /^data:image\/(?:png|jpeg|gif|webp);base64,(?!$)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(connector.icon) ? connector.icon : null;
  const icon = packageIcon ?? logos[connector.name];
  if (icon) return <span className={`connector-icon connector-brand-icon ${large ? 'large' : ''}`} aria-hidden="true"><img src={icon} alt="" /></span>;
  const hue = [...connector.name].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  return <span className={`connector-icon ${large ? 'large' : ''}`} style={{ background: `hsl(${hue} 25% 24%)`, color: `hsl(${hue} 65% 80%)` }} aria-hidden="true">{(connector.display_name || connector.name).slice(0, 1).toUpperCase()}</span>;
}

export function ConnectorDetailLayout({ connector, children, rulesCount, operationsCount }: PropsWithChildren<{ connector: Connector; rulesCount?: number | null; operationsCount?: number | null }>) {
  // The managed Feishu surface owns its title, account summary and diagnostics.
  // A second generic summary would push the authorization controls below the fold.
  if (connector.name === 'connector.builtin.feishu') return <><div className="connector-detail-heading"><ConnectorIcon connector={connector} large /></div>{children}</>;
  return <>
    <div className="connector-detail-heading"><ConnectorIcon connector={connector} large /><h2>{connector.display_name || connector.name}</h2><p>{connector.description || '连接你的应用与服务。'}</p><span className={`connector-status ${connector.connection.status === 'connected' ? 'connected' : ''}`}>{connector.available ? connectorStatusLabel(connector.connection.status) : '暂不可用'}</span></div>
    <h3 className="settings-group-title">连接信息</h3><div className="settings-surface">
      <div className="settings-row"><strong>账号</strong><span>{connector.connection.account_label || '暂无账号信息'}</span></div>
      <div className="settings-row"><strong>来源</strong><span>{connectorSourceLabel(connector.source)}</span></div>
      <div className="settings-row"><strong>提供的操作</strong><span>{operationsCount ?? connector.operations} 项{rulesCount != null && ` · ${rulesCount} 条规则`}</span></div>
      {connector.connection.verified_at && <div className="settings-row"><strong>最近验证</strong><span>{Number.isNaN(Date.parse(connector.connection.verified_at)) ? '暂无验证时间' : new Date(connector.connection.verified_at).toLocaleString('zh-CN')}</span></div>}
    </div>
    {children}
  </>;
}
