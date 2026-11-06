import { ConnectorDetail, type ConnectorDetailAction } from "@blade-hq/agent-react/connectors";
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

export function ConnectorDetailLayout({ connector, children, actions }: PropsWithChildren<{ connector: Connector; actions?: ConnectorDetailAction[] }>) {
  return <ConnectorDetail title={connector.display_name || connector.name} icon={<ConnectorIcon connector={connector} />} account={connector.connection.account_label} status={connector.available ? connector.connection.status === 'connected' ? 'connected' : connector.connection.status === 'disconnected' ? 'disconnected' : 'attention' : 'attention'} connected={false} actions={actions} connection={children} />;
}
