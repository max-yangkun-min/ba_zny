/** Settings: what the assistant should do, and how to push events to it.
 *
 * Two panes, both editable from here, and both the same data the assistant
 * itself reads and writes in conversation — the rules in particular are one
 * list, not a separate setting.
 */
import { ModelSettings } from './ModelSettings';
import { EmailSettings } from './EmailSettings';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, LoaderCircle, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, request, time } from './api';

export function SettingsPanel({ accountId, accountName, onError, onLogout, onReset, resetBusy, logoutBusy, logoutError, isAdmin }: {
  accountId: string;
  accountName: string;
  onError: (message: string) => void;
  onLogout: () => void;
  onReset: () => void;
  /** True while a reset is in flight, so the button cannot be pressed twice. */
  resetBusy: boolean;
  logoutBusy: boolean;
  logoutError?: string;
  isAdmin?: boolean;
}) {
  const [error, setError] = useState('');
  const reportError = (message: string) => { setError(message); onError(message); };
  const [section, setSection] = useState<'assistant' | 'rules' | 'push' | 'email'>('assistant');
  return <div className="settings-shell">
    <nav className="settings-rail" aria-label="设置分组">
      {([['assistant', '助手'], ['rules', '规则'], ['push', '推送接口'], ['email', '邮件']] as const).map(([key, label]) =>
        <button key={key} className={section === key ? 'active' : ''} onClick={() => setSection(key)}>{label}</button>)}
    </nav>
    <div className="settings-pane">
      {(error || logoutError) && <p className="error" role="alert">{error || logoutError}</p>}
      {section === 'assistant'
        ? <AssistantPane accountName={accountName} onLogout={onLogout} onReset={onReset} resetBusy={resetBusy} logoutBusy={logoutBusy} isAdmin={isAdmin} />
        : section === 'email' ? <EmailSettings owner={accountId} isAdmin={isAdmin === true} />
        : section === 'rules'
          ? <RulesPane onError={reportError} />
          : <PushPane onError={reportError} />}
    </div>
  </div>;
}

/** Who the assistant is connected as, and the two account-level actions. */
function AssistantPane({ accountName, onLogout, onReset, resetBusy, logoutBusy, isAdmin }: {
  accountName: string; onLogout: () => void; onReset: () => void; resetBusy: boolean; logoutBusy: boolean; isAdmin?: boolean;
}) {
  return <section className="settings-section assistant-pane">
    <h3>助手</h3>
    <div className="settings-profile">
      <div className="user-avatar">{accountName.slice(0, 1)}</div>
      <div><strong>{accountName}</strong><p>已连接 Blade 账号</p></div>
    </div>
    {isAdmin && <ModelSettings />}
    <div className="settings-actions">
      <button className="secondary-button" disabled={resetBusy} onClick={onReset}>重置助手</button>
      <button className="secondary-button" disabled={logoutBusy} onClick={onLogout}>{logoutBusy ? '正在退出…' : '退出登录'}</button>
    </div>
  </section>;
}

/** Long-lived rules the assistant follows.
 *
 * The same data the assistant writes when it hears "以后遇到…就…": this list is
 * how the user reviews and corrects what was recorded, not a separate setting.
 */
function RulesPane({ onError }: { onError: (message: string) => void }) {
  const client = useQueryClient();
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const rules = useQuery({ queryKey: ['rules'], queryFn: () => api.rules.query() });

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

  return <section className="settings-section rules-pane">
    <h3>规则</h3>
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
      : !items.length ? <p className="muted">还没有规则。告诉助手你的习惯，它会记下来。</p>
      : <ul className="rules-list">{items.map(rule => <li key={rule.id}>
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
      </li>)}</ul>}
  </section>;
}

function PushPane({ onError }: { onError: (message: string) => void }) {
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
      // A brand new address is what the user came for, so show it straight away.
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

  return <section className="settings-section push-pane">
    <h3>推送接口</h3>
    <p className="settings-hint">把外部系统的事件推给助手。每一条推送都会记到「事件」列表里；助手默认不会因此打扰你，只有紧急事态才会通知。</p>

    <div className="push-create">
      <input aria-label="名称" placeholder="名称（可选，便于区分）" value={label}
        maxLength={60} onChange={e => setLabel(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !busy) create.mutate(); }} />
      <button className="sheet-primary compact" disabled={busy} onClick={() => create.mutate()}>
        {create.isPending ? <><LoaderCircle className="spin" size={14} />生成中</> : <><Plus size={15} />生成推送地址</>}
      </button>
    </div>

    <h4 className="push-subhead">已有的推送地址</h4>
    {tokens.isPending ? <p className="muted">正在读取…</p>
      : tokens.error ? <p className="error">读取失败，请重试</p>
      : !items.length ? <p className="muted">还没有推送地址。</p>
      : <div className="push-list">{items.map(item => {
        const shown = revealed.has(item.id);
        return <div className="push-row-group" key={item.id}>
          <div className="push-row">
            <div className="push-row-text">
              <strong>{item.label || '未命名'}</strong>
              <span>{item.enabled ? '已启用' : '已停用'} · {item.lastUsedAt ? `最近使用 ${time(item.lastUsedAt)}` : '尚未使用'}</span>
            </div>
            <div className="push-row-actions">
              <button disabled={busy} onClick={() => toggleReveal(item.id)}>{shown ? '收起' : '查看'}</button>
              <button disabled={busy} onClick={() => toggle.mutate({ tokenId: item.id, enabled: !item.enabled })}>{item.enabled ? '停用' : '启用'}</button>
              <button disabled={busy} title="重新生成地址，旧的立即失效" onClick={() => rotate.mutate(item.id)}><RefreshCw size={13} />重置</button>
              <button disabled={busy} aria-label={`删除 ${item.label || '推送地址'}`}
                onClick={() => confirmDelete === item.id ? remove.mutate(item.id) : setConfirmDelete(item.id)}>
                {confirmDelete === item.id ? '确认删除？' : <Trash2 size={13} />}
              </button>
            </div>
          </div>
          {shown && (item.url ? <div className="push-url"><code>{item.url}</code>
            <button className="push-copy" aria-label="复制推送地址" onClick={() => void copy(item.url, item.id)}>
              {copied === item.id ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div> : <p className="muted small push-url-missing">这个地址是在旧版本里生成的，已无法查看，请点「重置」重新生成。</p>)}
          {shown && item.url && <pre className="push-curl">{`curl -X POST '${item.url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"source":"我的系统","message_id":"001","content":"收到一条新事件"}'`}</pre>}
          {shown && item.url && <TestPush url={item.url} source={item.label} onError={onError} />}
        </div>;
      })}</div>}
  </section>;
}

/** Send one test event through the address the user is looking at.
 *
 * It posts to the real endpoint rather than a dry-run route, so a success means
 * the whole path works: token, storage, and the delivery to the assistant. The
 * event it sends is a normal one, so it also shows up in the 事件 list.
 */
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
          // A fresh id every time: the endpoint dedupes on (source, message_id),
          // so reusing one would look like a replay.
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
