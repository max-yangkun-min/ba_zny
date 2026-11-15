import { ConnectorSetup } from './ConnectorSetup';
import { FormSelect } from './FormSelect';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { LoaderCircle } from 'lucide-react';
import { Modal } from './Modal';
import './connectors.css';
import { api } from './api';
import { BrowserPanel } from './Browser';
import { ConfigConnection, type ConnectorDetailOptions, ConnectorConnection as SharedConnectorConnection } from '@blade-hq/agent-react/connectors';
import { connectorForm, fieldType, type Property } from './connector-form';

type View = Awaited<ReturnType<typeof api.connector.query>>;
const pointer = (key: string) => '/' + key.replace(/~/g, '~0').replace(/\//g, '~1');

export function ConnectorConnection({ name, label, onChanged, request = false, onRequestClose, initialPage, authorizationCapabilities, authorizationMessageId, authorizationDescription, detail }: { name: string; label: string; detail?: ConnectorDetailOptions; request?: boolean; onRequestClose?: () => void; onChanged: () => Promise<unknown>; initialPage?: 'manage'; authorizationCapabilities?: string[]; authorizationMessageId?: string; authorizationDescription?: string }) {
  const view = useQuery({ queryKey: ['connector', name], queryFn: () => api.connector.query({ name }, { signal: AbortSignal.timeout(15000) }), retry: false, staleTime: 0 });
  const [showForm, setShowForm] = useState(false);
  const [showSetup, setShowSetup] = useState(false);
  const previousConnected = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (!view.data || name !== 'connector.builtin.feishu') return;
    const connected = view.data.connection.status === 'connected';
    if (previousConnected.current === false && connected) setShowSetup(true);
    previousConnected.current = connected;
  }, [name, view.data?.connection.status]);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [notice, setNotice] = useState('');
  const [authorization, setAuthorization] = useState<Awaited<ReturnType<typeof api.startConnectorAuthorization.mutate>> | null>(null);
  useEffect(() => {
    if (!authorization) return;
    return () => { void api.cancelConnectorAuthorization.mutate({ authorizationId: authorization.authorizationId }).catch(() => undefined); };
  }, [authorization?.authorizationId]);
  const startAuthorization = useMutation({ mutationFn: () => api.startConnectorAuthorization.mutate({ name }), onSuccess: setAuthorization, onError: e => setNotice(e.message) });
  const openedRequest = useRef(false);
  useEffect(() => {
    if (!request || !view.data || openedRequest.current) return;
    openedRequest.current = true;
    if (view.data.connection.status === 'connected' || view.data.deviceAuthorization || view.data.managedAuthorization) return;
    if (view.data.browserAuthorization) startAuthorization.mutate();
    else setShowForm(true);
  }, [request, view.data?.name]);
  const disconnect = useMutation({ mutationFn: () => api.disconnectConnector.mutate({ name }), onSuccess: () => { setConfirmDisconnect(false); setNotice(view.data?.deviceAuthorization ? '已停用 BA 连接，SuperWork 账号和助手消息订阅继续保留。' : '已断开连接'); }, onError: e => setNotice(e.message), onSettled: async () => { await Promise.all([view.refetch(), onChanged()]); } });
  if (view.isPending) return <p className="settings-footnote" role="status">正在读取连接方式…</p>;
  if (!view.data) return <div className={detail ? "connector-detail-connection" : "connector-manage"}><p className="error" role="alert">{view.error?.message}</p><button className="secondary-button" onClick={() => { void view.refetch(); }}>重新加载</button></div>;
  const connected = view.data.connection.status === 'connected';
  if (detail && !view.data.deviceAuthorization && !view.data.managedAuthorization) return <>
    <ConfigConnection editDescription={view.data.browserAuthorization ? "重新登录业务账号" : undefined} detail={detail} status={view.data.connection.status} account={view.data.connection.account_label} verifiedAt={view.data.connection.verified_at} busy={disconnect.isPending || startAuthorization.isPending} onEdit={() => { if (view.data.browserAuthorization) startAuthorization.mutate(); else setShowForm(true); }} onDisconnect={() => disconnect.mutateAsync()} connection={view.data.browserAuthorization ? <button type="button" className="settings-primary" disabled={startAuthorization.isPending} onClick={() => startAuthorization.mutate()}>连接账号</button> : <ConnectionForm inline name={name} label={label} view={view.data} onClose={() => {}} onReload={async () => { await Promise.all([view.refetch(), onChanged()]); }} onConnected={() => setNotice('已连接')} />} />
    {notice && <output>{notice}</output>}
    {authorization && <ConnectionForm key={authorization.authorizationId} name={name} label={label} view={authorization.view} authorization={authorization} onClose={async () => { await api.cancelConnectorAuthorization.mutate({authorizationId:authorization.authorizationId});setAuthorization(null); }} onReload={async () => { await Promise.all([view.refetch(), onChanged()]); }} onConnected={() => setAuthorization(null)} />}
    {showForm && <ConnectionForm name={name} label={label} view={view.data} onClose={() => setShowForm(false)} onReload={async () => { await Promise.all([view.refetch(), onChanged()]); }} onConnected={() => setShowForm(false)} />}
  </>;
  return <><div className={detail ? "connector-detail-connection" : "connector-manage"}>
    {notice && <p role="status">{notice}</p>}
    {(view.data.deviceAuthorization || view.data.managedAuthorization) && <SharedConnectorConnection key={name} detail={detail && { ...detail, name }} type={view.data.managedAuthorization ? "managed" : "device"} autoAuthorize={request} authorizationCapabilities={authorizationCapabilities} authorizationDescription={authorizationDescription} onAuthorizationDismiss={authorizationMessageId ? onRequestClose : undefined} initialPage={initialPage} read={() => api.connectorDeviceAuthorization.query({ name }, { signal: AbortSignal.timeout(15000) })} act={(action, options) => api.authorizeDeviceConnector.mutate({ name, action, ...options, ...(authorizationMessageId ? {messageId:authorizationMessageId} : {}) })} plan={capabilities => api.connectorAuthorizationPlan.mutate({ name, capabilities })} diagnostics={() => api.connectorDiagnostics.query({ name })} onChanged={async () => { await Promise.all([view.refetch(), onChanged()]); }} onDisable={() => api.disconnectConnector.mutate({ name })} bindDelivery />}
    {!connected && !view.data.deviceAuthorization && !view.data.managedAuthorization && <>
      <button className="settings-primary" disabled={startAuthorization.isPending || disconnect.isPending} onClick={() => {
        setNotice('');
        if (view.data.browserAuthorization) startAuthorization.mutate();
        else setShowForm(true);
      }}>{startAuthorization.isPending ? <><LoaderCircle size={16} className="spin" />正在准备登录页面</> : view.data.browserAuthorization ? '连接账号' : '连接'}</button>
    </>}
    {request && connected && <button className="settings-primary" onClick={() => { void onChanged(); }}>继续任务</button>}
    {!request && !view.data.deviceAuthorization && !view.data.managedAuthorization && view.data.connection.status !== 'disconnected' && (confirmDisconnect ? <div className="connector-disconnect-confirm"><p>{view.data.deviceAuthorization ? "停用后，BA 会话无法使用此连接；SuperWork 账号与助手消息订阅继续保留。" : "断开后，所有使用此连接的会话都将无法继续访问该账号。"}</p><div><button className="secondary-button" disabled={disconnect.isPending} onClick={() => setConfirmDisconnect(false)}>取消</button><button className="settings-danger" disabled={disconnect.isPending} onClick={() => { setNotice(''); disconnect.mutate(); }}>{disconnect.isPending ? '正在处理…' : view.data.deviceAuthorization ? '确认停用' : '确认断开'}</button></div></div> : <><button className="settings-danger" disabled={startAuthorization.isPending} onClick={() => { setNotice(''); setConfirmDisconnect(true); }}>{view.data.deviceAuthorization ? "停用 BA 连接" : "断开连接"}</button><p className="connector-action-note">{view.data.deviceAuthorization ? "此操作仅停用 BA；停止接收消息需在 SuperWork 暂停订阅。" : "断开后，助手将无法通过此连接访问你的账号。"}</p></>)}

    {authorization && <ConnectionForm key={authorization.authorizationId} name={name} label={label} view={authorization.view} authorization={authorization} onClose={async () => { await api.cancelConnectorAuthorization.mutate({ authorizationId: authorization.authorizationId }); setAuthorization(null); onRequestClose?.(); }} onReload={async () => { await Promise.all([view.refetch(), onChanged()]); }} onConnected={() => { setAuthorization(null); setNotice('已连接'); }} />}
    {showForm && <ConnectionForm name={name} label={label} view={view.data} onClose={() => { setShowForm(false); onRequestClose?.(); }} onReload={async () => { await Promise.all([view.refetch(), onChanged()]); }} onConnected={() => { setShowForm(false); setNotice('已连接'); }} />}
  </div>{showSetup && <ConnectorSetup onClose={()=>setShowSetup(false)} onSaved={setNotice} />}</>;
}

function ConnectionForm({ name, label, view, inline = false, authorization, onClose, onReload, onConnected }: { inline?: boolean; authorization?: Awaited<ReturnType<typeof api.startConnectorAuthorization.mutate>>; name: string; label: string; view: View; onClose: () => void | Promise<void>; onReload: () => Promise<void>; onConnected: () => void }) {
  const control = useRef<{ release: () => Promise<void> } | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const connect = useMutation({ mutationFn: (input: Parameters<typeof api.connectConnector.mutate>[0]) => api.connectConnector.mutate(input) });
  const close = async () => {
    try { if (authorization) await control.current?.release(); await onClose(); }
    catch { setError('登录窗口尚未关闭，请重试。'); }
  };
  const schema = view.config.schema ?? { type: 'object', properties: {} };
  const { fields, required, alternatives, unsupported } = connectorForm(schema);
  const fieldValue = (key: string, field: Property) => {
    if (Object.hasOwn(draft, key)) return draft[key];
    if (field.writeOnly) return '';
    const value = view.config.values[key] ?? field.default;
    if (value === undefined || value === null) return fieldType(field) === 'boolean' ? 'false' : '';
    return field.enum ? JSON.stringify(value) : ['object', 'array'].includes(fieldType(field) ?? '') ? JSON.stringify(value, null, 2) : String(value);
  };
  const change = (key: string, value: string) => setDraft(old => ({ ...old, [key]: value }));
  const content = <>
    {authorization && <><p className="connector-action-note">在浏览器中完成登录或扫码，完成后点击“我已完成登录”。</p><BrowserPanel browser={authorization.browser} controlRef={control} onClose={() => { if (!connect.isPending) void close(); }} /></>}
    {unsupported || view.config.state === 'error' ? <><p role="alert">{view.config.state === 'error' ? '无法读取此连接器的配置，请让助手检查连接器后重试。' : '此连接方式暂不支持在这里填写，请让助手调整连接器配置后重试。'}</p></> : <form onSubmit={async e => {
      e.preventDefault(); setError('');
      const set: { path: string; value: any }[] = []; const remove: string[] = [];
      try {
        for (const [key, field] of fields) {
          if (!Object.hasOwn(draft, key) && (Object.hasOwn(view.config.values, key) || field.writeOnly || field.default === undefined && field.const === undefined && !(fieldType(field) === 'boolean' && required.includes(key)))) continue;
          const value = field.const ?? fieldValue(key, field);
          if (field.writeOnly && value === '') continue; // Keep BA's saved secret.
          const kind = fieldType(field);
          if (value === '' && kind !== 'string') { if (Object.hasOwn(view.config.values, key)) remove.push(pointer(key)); continue; }
          const parsed = field.const !== undefined ? field.const : field.enum || kind === 'object' || kind === 'array' ? JSON.parse(String(value)) : kind === 'boolean' ? value === 'true' : kind === 'number' || kind === 'integer' ? Number(value) : value;
          set.push({ path: pointer(key), value: parsed });
        }
        if (authorization) await control.current?.release();
        await connect.mutateAsync({ ...(authorization ? { authorizationId: authorization.authorizationId } : {}), name, expected_revision: view.config.revision, set, remove });
        await onReload(); onConnected();
      } catch (failure) { setError(failure instanceof SyntaxError ? '请检查 JSON 字段格式。' : failure instanceof Error ? failure.message : '连接未完成，请重试'); await onReload(); }
    }}>
      <p className="connector-form-intro">{fields.length ? '填写账号信息，验证通过后连接。已保存的密码或密钥留空即可保持不变。' : '无需填写账号，点击下方按钮验证连接。'}</p>
      {alternatives && <p className="connector-action-note">以下任意一组填写完整即可：{alternatives.map(group => group.map(key => fields.find(([name]) => name === key)?.[1].title || key).join(' + ')).join('；或 ')}。</p>}
      {fields.map(([key, field]) => {
        if (field.const !== undefined) return null;
        const id = `connector-field-${key}`; const kind = fieldType(field); const value = fieldValue(key, field);
        const saved = view.config.write_only.includes(pointer(key));
        const needed = required.includes(key) && !(field.writeOnly && saved);
        return <div className="connector-form-field" key={key}><label htmlFor={id}>{field.title || key}{needed && <span> *</span>}</label>
          {kind === 'boolean' && !field.enum ? <input id={id} type="checkbox" checked={value === 'true'} disabled={connect.isPending} onChange={e => change(key, String(e.target.checked))} /> : field.enum && !field.writeOnly ? <FormSelect id={id} label={field.title || key} value={value} required={needed} disabled={connect.isPending} onValueChange={next => change(key, next)} options={[{ value: '', label: '请选择' }, ...field.enum.map(option => ({ value: JSON.stringify(option), label: String(option) }))]} /> : kind === 'object' || kind === 'array' ? <textarea id={id} value={value} required={needed} disabled={connect.isPending} placeholder={kind === 'array' ? 'JSON 数组，例如 []' : 'JSON 对象，例如 {}'} onChange={e => change(key, e.target.value)} /> : <input id={id} type={field.writeOnly ? 'password' : kind === 'number' || kind === 'integer' ? 'number' : 'text'} step={kind === 'integer' ? 1 : 'any'} autoComplete={field.writeOnly ? 'new-password' : 'off'} value={value} required={needed} disabled={connect.isPending} placeholder={saved ? '已保存，留空保持不变' : ''} onChange={e => change(key, e.target.value)} />}
          {field.description && <details><summary>如何获取</summary><p>{field.description}</p></details>}
        </div>;
      })}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="reset-actions">{!inline && <button type="button" className="secondary-button" disabled={connect.isPending} onClick={() => { void close(); }}>取消</button>}<button className="settings-primary" disabled={connect.isPending}>{connect.isPending ? '正在连接并验证…' : authorization ? '我已完成登录' : '连接并验证'}</button></div>
    </form>}
  </>;
  return inline ? <div className="connector-inline-form">{content}</div> : <Modal title={`${view.connection.status === 'connected' ? '更换账号 · ' : '连接 '}${label}`} className={`connector-form-dialog ${authorization ? 'connector-browser-dialog' : ''}`} dismissible={!connect.isPending} onClose={close}>{view.connection.status === 'connected' && <p className="connector-action-note">保存后旧账号的连接会被替换，使用规则保留。</p>}{content}</Modal>;
}
