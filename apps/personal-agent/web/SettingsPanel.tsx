import { DeveloperModeSettings, useDeveloperMode } from './developer-mode';
import { ConnectorSetupAction } from './ConnectorSetup';
import { ConnectorPushFrequency } from './ConnectorPushFrequency';
import { Button } from '@blade-hq/ui/components/button';
import { Devices } from './Devices';
import { AttentionSettings } from './AttentionSettings';
import { Connectors } from './Connectors';
import { ModelSettings } from './ModelSettings';
import { useEffect, useState } from 'react';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Globe2, Grid2X2, KanbanSquare, ListChecks, LoaderCircle, LogOut, Monitor, Plus, Radio, RefreshCw, Settings, ShieldAlert, Trash2 } from 'lucide-react';
import { api, request, time } from './api';
import './settings.css';
import { BrowserExtensionPane } from './BrowserExtensionPane';
import { CardsPane } from './CardsPane';
import { AdminSessionsPane } from './AdminSessionsPane';

const sections = [
  ['assistant', '通用', Settings], ['connectors', '连接器', Grid2X2],
  ['devices', '设备', Monitor], ['rules', '规则', ListChecks], ['cards', '卡片', KanbanSquare], ['push', '推送接口', Radio],
  ['browser', '浏览器', Globe2], ['adminSessions', '会话管理', ShieldAlert],
] as const;

export function SettingsPanel({ accountName, onError, onLogout, onReset, resetBusy, logoutBusy, logoutError, isAdmin }: {
  accountId: string;
  accountName: string;
  onError: (message: string) => void;
  onLogout: () => void;
  onReset: () => void;
  resetBusy: boolean;
  logoutBusy: boolean;
  logoutError?: string;
  isAdmin?: boolean;
}) {
  const [error, setError] = useState('');
  const reportError = (message: string) => { setError(message); onError(message); };
  const { enabled: developerMode } = useDeveloperMode();
  const [requestedSection, setSection] = useState<'assistant' | 'rules' | 'push' | 'connectors' | 'devices' | 'browser' | 'cards' | 'adminSessions'>('assistant');
  const section = (!developerMode && requestedSection === 'push') || (!isAdmin && requestedSection === 'adminSessions') ? 'assistant' : requestedSection;

  const [connectorTarget, setConnectorTarget] = useState<string | null>(null);
  useEffect(() => { if ((!developerMode && requestedSection === 'push') || (!isAdmin && requestedSection === 'adminSessions')) setSection('assistant'); }, [developerMode, isAdmin, requestedSection]);
  return <div className="settings-shell">
    <nav className="settings-rail" aria-label="设置分组">
      {sections.filter(([key]) => (key !== 'push' || developerMode) && (key !== 'adminSessions' || isAdmin === true)).map(([key, label, Icon]) =>
        <button key={key} aria-current={section === key ? 'page' : undefined} className={section === key ? 'active' : ''} onClick={() => { setConnectorTarget(null); setSection(key); }}><Icon size={20} aria-hidden="true" />{label}</button>)}
      <button className="settings-logout" disabled={logoutBusy} onClick={onLogout}><LogOut size={20} aria-hidden="true" />{logoutBusy ? '正在退出…' : '退出登录'}</button>
    </nav>
    <div className="settings-main">
      <header className="settings-page-heading"><h2 id="settings-page-title">{sections.find(([key]) => key === section)![1]}</h2></header>
      <div className="settings-pane" key={section} role="region" aria-labelledby="settings-page-title" tabIndex={0}>
      {(error || logoutError) && <p className="error" role="alert">{error || logoutError}</p>}
      {section === 'assistant'
        ? <AssistantPane accountName={accountName} isAdmin={isAdmin} onReset={onReset} resetBusy={resetBusy} />
        : section === 'devices' ? <Devices />
        : section === 'connectors' ? <Connectors initialConnectorName={connectorTarget} onOpenPush={() => setSection('push')} onOpenRules={() => setSection('rules')} />
        : section === 'browser' ? <BrowserExtensionPane />
<<<<<<< HEAD
        : section === 'cards' ? <CardsPane onError={reportError} />
=======
        : section === 'adminSessions' ? <AdminSessionsPane onError={reportError} />
>>>>>>> bbeb0d6319 (feat(personal-agent): add admin session and pending message management UI (#4871))
        : section === 'rules'
          ? <RulesPane onError={reportError} />
          : <PushPane onError={reportError} onManageConnector={name => { setConnectorTarget(name); setSection('connectors'); }} />}
      </div>
    </div>
  </div>;
}

function AssistantPane({ accountName, isAdmin, onReset, resetBusy }: {
  accountName: string; isAdmin?: boolean; onReset: () => void; resetBusy: boolean;
}) {
  return <section className="settings-section assistant-pane">
    <div className="settings-profile">
      <div className="user-avatar">{accountName.slice(0, 1)}</div>
      <div><strong>{accountName}</strong><p>已连接 Blade 账号</p></div>
      <Check size={18} aria-label="已连接" />
    </div>
    {isAdmin && <ModelSettings />}
    <AttentionSettings isAdmin={isAdmin === true} />
    <DeveloperModeSettings />
    <h3 className="settings-group-title">关于</h3>
    <div className="settings-surface settings-about">
      <span>版本</span><span>{import.meta.env.VITE_PA_VERSION}</span>
    </div>
    <section className="settings-reset-section" aria-label="重置助手">
      <Button type="button" variant="ghost" className="settings-surface settings-reset" disabled={resetBusy} onClick={onReset} aria-describedby="reset-data-description">重置助手</Button>
      <p id="reset-data-description" className="settings-hint reset-data-description">清空主会话及所有助理的消息、附件、目标、任务、定时安排及全部执行记录，停止当前任务和后续定时触发，并重新开始对话。此操作无法撤销。</p>
    </section>
  </section>;
}

function RulesPane({ onError }: { onError: (message: string) => void }) {
  const client = useQueryClient();
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const rules = useQuery({ queryKey: ['rules'], queryFn: () => api.rules.query() });
  const connectors = useQuery({ queryKey: ['connectors'], queryFn: () => api.connectors.query(), retry: false });

  const refresh = () => client.invalidateQueries({ queryKey: ['rules'] });
  const add = useMutation({
    mutationFn: () => api.addRule.mutate({ text: text.trim() }),
    onSuccess: () => { setText(''); void refresh(); },
    onError: e => onError(e.message),
  });
  const update = useMutation({
    mutationFn: (input: { ruleId: string; text: string }) => api.updateRule.mutate(input),
    onSuccess: () => { setEditing(null); void refresh(); },
    onError: e => onError(e.message),
  });
  const remove = useMutation({
    mutationFn: (ruleId: string) => api.deleteRule.mutate({ ruleId }),
    onSuccess: () => void refresh(),
    onError: e => onError(e.message),
  });

  const busy = add.isPending || update.isPending || remove.isPending;
  const items = rules.data?.rules ?? [];
  const feishuConnected = connectors.data?.connectors.some(connector => connector.name === 'connector.builtin.feishu' && connector.available && connector.connection.status === 'connected');
  // Existing connected users have no guide or source rules until they opt in.
  const sources = [...new Set([...items.map(rule => rule.source), ...(feishuConnected ? ['connector.builtin.feishu'] : [])])].sort((a,b) => a === null ? -1 : b === null ? 1 : a.localeCompare(b));

  return <section className="settings-section rules-pane">
    <p className="settings-hint">你希望助手长期遵守的事情。在对话里直接说“以后遇到……就……”也会记在这里，无需手动填写。</p>

    <div className="rules-create">
      <input aria-label="新规则" placeholder="例如：领导来了消息就通知我" value={text}
        maxLength={500} disabled={busy} onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && text.trim() && !busy) add.mutate(); }} />
      <button className="sheet-primary compact" disabled={busy || !text.trim()} onClick={() => add.mutate()}>
        {add.isPending ? <><LoaderCircle className="spin" size={14} />添加中</> : <><Plus size={15} />添加</>}
      </button>
    </div>

    {rules.isPending ? <p className="muted">正在读取…</p>
      : rules.error ? <p className="error">读取失败，请重试</p>
      : !sources.length ? <div className="settings-empty"><ListChecks size={32} aria-hidden="true" /><p>还没有规则。告诉助手你的习惯，它会记下来。</p></div>
      : <>{sources.map(source => <section key={source ?? 'mine'} className="rules-source-group">
        <div className="rules-source-heading"><h3 className="settings-group-title">{source === null ? '我的规则' : source === 'connector.builtin.feishu' ? '飞书' : '连接器规则'}</h3>{source === 'connector.builtin.feishu' && <ConnectorSetupAction />}</div>
        <ul className="rules-list">{items.filter(rule => rule.source === source).map(rule => <li key={rule.id}>
        {editing?.id === rule.id
          ? <>
            <input aria-label="修改规则" value={editing.text} maxLength={500} disabled={busy}
              autoFocus onChange={e => setEditing({ id: rule.id, text: e.target.value })}
              onKeyDown={e => {
                if (e.key === 'Enter' && editing.text.trim()) update.mutate({ ruleId: rule.id, text: editing.text });
                if (e.key === 'Escape') setEditing(null);
              }} />
            <div className="rules-actions">
              <button disabled={busy || !editing.text.trim()} onClick={() => update.mutate({ ruleId: rule.id, text: editing.text })}>保存</button>
              <button disabled={busy} onClick={() => setEditing(null)}>取消</button>
            </div>
          </>
          : <>
            <span>{rule.text}</span>
            <div className="rules-actions">
              <button disabled={busy} onClick={() => setEditing({ id: rule.id, text: rule.text })}>修改</button>
              <button disabled={busy} aria-label={`删除规则：${rule.text}`} onClick={() => remove.mutate(rule.id)}><Trash2 size={13} /></button>
            </div>
          </>}
      </li>)}</ul></section>)}</>}
  </section>;
}

const managedPushLabels: Record<string, string> = { enabled: '推送中', paused: '已暂停', not_bound: '尚未接入', disconnected: '已断开', unverified: '待核验' };

function PushPane({ onError, onManageConnector }: { onError: (message: string) => void; onManageConnector: (name: string) => void }) {
  const client = useQueryClient();
  const [label, setLabel] = useState('');
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [copied, setCopied] = useState('');
  const [confirmDelete, setConfirmDelete] = useState('');
  const tokens = useQuery({ queryKey: ['pushTokens'], queryFn: () => api.pushTokens.query() });

  const refresh = () => client.invalidateQueries({ queryKey: ['pushTokens'] });
  const create = useMutation({
    mutationFn: () => api.createPushToken.mutate({ label: label.trim() }),
    onSuccess: data => {
      setLabel('');
      setRevealed(current => new Set(current).add(data.id));
      void refresh();
    },
    onError: e => onError(e.message),
  });
  const rotate = useMutation({
    mutationFn: (tokenId: string) => api.rotatePushToken.mutate({ tokenId }),
    onSuccess: (_data, tokenId) => { setRevealed(current => new Set(current).add(tokenId)); void refresh(); },
    onError: e => onError(e.message),
  });
  const toggle = useMutation({
    mutationFn: (input: { tokenId: string; enabled: boolean }) => api.setPushTokenEnabled.mutate(input),
    onSuccess: () => void refresh(),
    onError: e => onError(e.message),
  });
  const remove = useMutation({
    mutationFn: (tokenId: string) => api.deletePushToken.mutate({ tokenId }),
    onSuccess: () => { setConfirmDelete(''); void refresh(); },
    onError: e => onError(e.message),
  });

  const copy = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied(current => current === key ? '' : current), 2000);
    } catch { onError('复制失败，请手动选择文本复制'); }
  };
  const toggleReveal = (id: string) => setRevealed(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const busy = create.isPending || rotate.isPending || toggle.isPending || remove.isPending;
  const items = tokens.data?.tokens ?? [];
  const connectorTitles: Record<string, string> = {
    'connector.builtin.feishu': '飞书',
    'connector.builtin.qq-mail': 'QQ 邮箱',
    'connector.builtin.netease-mail': '网易邮箱',
  };
  const sections = Object.entries(connectorTitles).flatMap(([name, title]) => {
    const entries = items.filter(item => item.managed && item.connector_name === name);
    return entries.length ? [{ id: name, title: `内置 · ${title}`, entries }] : [];
  });
  sections.push({ id: 'default', title: '默认推送', entries: items.filter(item => !item.managed) });

  return <section className="settings-section push-pane">
    <p className="settings-hint">把外部系统的事件推给助手。每一条推送都会记到「事件」列表里；助手默认不会因此打扰你，只有紧急事态才会通知。</p>

    {items.some(item=>item.push_settings) && <p className="settings-hint">也可以直接跟助手说，调整飞书或邮箱的推送频率。</p>}
    {tokens.isPending ? <p className="muted">正在读取…</p>
      : tokens.error ? <p className="error">读取失败，请重试</p>
      : <div className="push-sections">{sections.map(section => <details className="push-section" key={section.id} open>
        <summary>{section.title}</summary>
        <div className="push-section-body">
          {section.id === 'default' && <>
            <div className="push-create">
              <input aria-label="名称" placeholder="名称（可选，便于区分）" value={label}
                maxLength={60} onChange={e => setLabel(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !busy) create.mutate(); }} />
              <button className="sheet-primary compact" disabled={busy} onClick={() => create.mutate()}>
                {create.isPending ? <><LoaderCircle className="spin" size={14} />生成中</> : <><Plus size={15} />生成推送地址</>}
              </button>
            </div>

          {!section.entries.length && <p className="muted">还没有推送地址。</p>}
          </>}
          <div className="push-list">{section.entries.map(item => {
        const shown = !item.managed && revealed.has(item.id);
        const connectorName = item.connector_name;
        return <div className="push-row-group" key={item.id}>
          <div className="push-row">
            <div className="push-row-text">
              <strong>{item.managed ? connectorTitles[connectorName ?? ''] : item.label || '未命名'}</strong>
              <span>{item.managed ? `${({ 'connector.builtin.feishu': '飞书连接器', 'connector.builtin.qq-mail': 'QQ 邮箱', 'connector.builtin.netease-mail': '网易邮箱' }[connectorName ?? ''] ?? '连接器')} · ${managedPushLabels[item.managed_state ?? 'unverified'] ?? '待核验'}` : `${item.enabled ? '已启用' : '已停用'} · ${item.lastUsedAt ? `最近使用 ${time(item.lastUsedAt)}` : '尚未使用'}`}</span>
            </div>
            <div className="push-row-actions">
              {item.managed ? <button type="button" disabled={!connectorName} onClick={() => { if (connectorName) onManageConnector(connectorName); }}>前往连接器管理</button> : <>
              <button disabled={busy} onClick={() => toggleReveal(item.id)}>{shown ? '收起' : '查看'}</button>
              <button disabled={busy} onClick={() => toggle.mutate({ tokenId: item.id, enabled: !item.enabled })}>{item.enabled ? '停用' : '启用'}</button>
              <button disabled={busy} title="重新生成地址，旧的立即失效" onClick={() => rotate.mutate(item.id)}><RefreshCw size={13} />重置</button>
              <button disabled={busy} aria-label={`删除 ${item.label || '推送地址'}`}
                onClick={() => confirmDelete === item.id ? remove.mutate(item.id) : setConfirmDelete(item.id)}>
                {confirmDelete === item.id ? '确认删除？' : <Trash2 size={13} />}
              </button>
              </>}
            </div>
          </div>
          {item.managed && connectorName && <ConnectorPushFrequency connector={connectorName} onError={onError} />}
          {shown && (item.url ? <div className="push-url"><code>{item.url}</code>
            <button className="push-copy" aria-label="复制推送地址" onClick={() => void copy(item.url, item.id)}>
              {copied === item.id ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div> : <p className="muted small push-url-missing">这个地址是在旧版本里生成的，已无法查看，请点「重置」重新生成。</p>)}
          {shown && item.url && <pre className="push-curl">{`curl -X POST '${item.url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"source":"我的系统","message_id":"001","content":"收到一条新事件"}'`}</pre>}
          {shown && item.url && <TestPush url={item.url} source={item.label} onError={onError} />}
        </div>;
      })}</div>
        </div>
      </details>)}</div>}
  </section>;
}

function TestPush({ url, source, onError }: { url: string; source: string; onError: (message: string) => void }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState('');
  const [result, setResult] = useState('');

  const send = useMutation({
    mutationFn: () => {
      const label = source.trim() || '我的系统';
      return request<{ stored: number; duplicates: number; skipped: number }>(pushPath(url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: label,
          message_id: `test-${Date.now()}`,
          content: content.trim() || '这是一条测试事件',
          platform: label,
        }),
      });
    },
    onSuccess: value => {
      setResult(value.stored ? '事件已入库，等待助手处理。' : '已发送，但被当作重复事件。');
      setContent('');
      void client.invalidateQueries({ queryKey: ['channelEvents'] });
    },
    onError: e => { setResult(''); onError(e.message); },
  });

  return <div className="push-test">
    <button className="push-test-toggle" onClick={() => { setOpen(v => !v); setResult(''); }}>
      {open ? '收起测试' : '试一下'}
    </button>
    {open && <div className="push-test-body">
      <input aria-label="测试事件内容" placeholder="要推送的内容（可留空）" value={content}
        maxLength={200} disabled={send.isPending}
        onChange={e => setContent(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !send.isPending) send.mutate(); }} />
      <button className="sheet-primary compact" disabled={send.isPending} onClick={() => send.mutate()}>
        {send.isPending ? <><LoaderCircle className="spin" size={14} />发送中</> : '发送测试事件'}
      </button>
      {result && <p className="settings-hint push-test-result" role="status">{result}可以在「事件」里看到。</p>}
    </div>}
  </div>;
}

/** The push path without its origin.
 *
 * The displayed URL is absolute so it can be copied elsewhere, but sending the
 * test from this page must stay same-origin: in development the UI is served
 * from the dev server while publicUrl points at the backend port, so posting the
 * absolute URL would be a cross-origin request.
 */
function pushPath(url: string): string {
  try { return new URL(url).pathname; } catch { return url; }
}
