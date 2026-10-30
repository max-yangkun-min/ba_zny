import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, CircleAlert, Globe2, LoaderCircle, Puzzle } from 'lucide-react';
import { request } from './api';
import { desktop } from './Desktop';

export function BrowserExtensionPane() {
  const client = useQueryClient();
  const native = Boolean(desktop?.isWindows && desktop.extensionStatus);
  const connection = useQuery({ queryKey: ['browser-extension-status'], queryFn: () => request<{ online: boolean; clients?: { build_id?: string | null }[] }>('/api/desktop/browser-status'), refetchInterval: 5000 });
  const files = useQuery({ queryKey: ['browser-extension-files'], queryFn: () => desktop!.extensionStatus(), enabled: native, refetchInterval: 5000 });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [openingBrowser, setOpeningBrowser] = useState<'chrome' | 'edge' | null>(null);
  const openBrowser = async (browser: 'chrome' | 'edge') => {
    if (openingBrowser) return;
    setOpeningBrowser(browser); setError(''); setNotice('');
    try {
      await desktop!.openExtensionBrowser(browser);
      setNotice(`已打开 ${browser === 'chrome' ? 'Chrome' : 'Edge'} 扩展页，插件文件夹位置也已复制。接下来开启“开发者模式”，点击“加载已解压的扩展程序”，再粘贴文件夹位置。`);
    } catch (e) { setError(e instanceof Error ? e.message : '打开未完成，请重试。'); }
    finally { setOpeningBrowser(null); }
  };
  const prepare = useMutation({ mutationFn: () => desktop!.prepareExtension(), onSuccess: result => {
    client.setQueryData(['browser-extension-files'], result);
    setNotice('插件已准备好。接下来选择你常用的浏览器，完成加载和登录。'); setError('');
  }, onError: e => { setError(e.message); void files.refetch(); } });
  const action = (work: () => Promise<void>, message = '') => { setError(''); setNotice(''); void work().then(() => setNotice(message)).catch(e => setError(e.message)); };
  const buildId = files.data?.buildId;
  const prepared = files.data?.state === 'prepared' && Boolean(buildId);
  const preparing = prepare.isPending || files.data?.state === 'updating';
  // A failed check must not present stale online data as a confirmed connection.
  const connected = !connection.error && connection.data?.online === true;
  const connectedBuilds = connection.data?.clients?.map(c => c.build_id).filter(Boolean) ?? [];
  const needsReload = connected && prepared && connectedBuilds.length > 0 && !connectedBuilds.includes(buildId);
  const status = connection.isPending ? 'checking' : connection.error ? 'unknown' : connected ? 'connected' : 'waiting';
  const statusTitle = status === 'checking' ? '正在检查连接' : status === 'unknown' ? '暂时无法确认连接' : connected ? '浏览器已连接' : '等待浏览器连接';
  const statusDescription = status === 'checking' ? '正在确认是否有浏览器连接到你的 Blade 账号。'
    : status === 'unknown' ? '这次未能获取最新状态，请点击“重新检查”。'
    : connected ? '当前账号的浏览器已就绪，可以回到聊天，让助手帮你处理网页。'
    : prepared ? '插件已准备好。再完成浏览器加载和账号登录，就可以使用了。' : '按下方步骤连接 Chrome 或 Edge，首次设置完成后即可使用。';
  const recheck = () => { void connection.refetch(); if (native) void files.refetch(); };
  const guide = <div className="extension-steps">
    <section className={`extension-step ${native && prepared ? 'completed' : ''}`}>
      <header><span className={`extension-step-number ${prepared ? 'done' : ''}`}>{prepared ? <Check size={15} /> : '1'}</span><h4>准备插件</h4><span className="extension-step-state">{native ? preparing ? '正在准备…' : prepared ? '已准备好' : files.isPending ? '正在读取状态…' : '待准备' : '下载后解压'}</span></header>
      {(!native || !prepared) && <p>{native ? '登录客户端后会自动准备插件。也可以点击下面的按钮重试。' : '下载官方插件，将压缩包解压到一个方便找到的文件夹。'}</p>}
      {native ? !prepared && <button className="sheet-primary compact" disabled={preparing || files.isPending} onClick={() => prepare.mutate()}>{preparing ? '正在准备…' : '准备插件'}</button> : <a className="sheet-primary compact" href="/api/desktop/browser-extension.zip" download>下载插件</a>}
      {(files.error || files.data?.detail) && <p className="error" role="alert">{files.data?.detail || '未能读取插件状态，请重新准备。'}</p>}
    </section>
    <section className="extension-step">
      <header><span className="extension-step-number">2</span><h4>在常用浏览器中加载</h4></header>
      <p>Chrome 和 Edge 任选一个即可，首次使用时加载一次。</p>
      {native && <div className="browser-extension-actions">{(['chrome','edge'] as const).map(browser => <button key={browser} className="sheet-primary compact" disabled={!prepared || preparing || openingBrowser !== null} aria-busy={openingBrowser === browser} onClick={() => { void openBrowser(browser); }}><Globe2 size={16} />{openingBrowser === browser ? '正在打开…' : `打开 ${browser === 'chrome' ? 'Chrome' : 'Edge'} 扩展页`}</button>)}</div>}
      <ol className="extension-load-instructions">
        <li>在扩展页开启<strong>“开发者模式”</strong>。</li>
        <li>点击<strong>“加载已解压的扩展程序”</strong>。</li>
        <li>{native ? '在文件夹选择窗口的地址栏粘贴已复制的位置，再选择这个文件夹。' : '选择刚才解压得到的插件文件夹。'}</li>
      </ol>
      {native && prepared && <button className="secondary-button" onClick={() => action(() => desktop!.copyExtensionFolder(), '插件文件夹位置已复制，请粘贴到文件夹选择窗口的地址栏。')}>再次复制文件夹位置</button>}
    </section>
    <section className="extension-step">
      <header><span className="extension-step-number">3</span><h4>打开插件，登录账号</h4></header>
      <p>点击浏览器右上角的拼图图标，找到并打开 <strong>Blade</strong>，使用与客户端相同的账号登录。</p>
      <div className="extension-login-tip"><Puzzle size={17} /><span>完成后，上方会自动显示“浏览器已连接”，无需手动确认。</span></div>
    </section>
  </div>;
  return <section className="settings-section browser-extension-pane">
    <p className="extension-intro">连接你常用的浏览器，让助手帮你查资料、读取网页或处理网页上的事务。</p>
    <div className="extension-connection" data-status={status}>
      <span className="extension-status-icon" aria-hidden="true">{status === 'checking' ? <LoaderCircle className="spin" size={21} /> : connected ? <Check size={21} /> : status === 'unknown' ? <CircleAlert size={21} /> : <Puzzle size={21} />}</span>
      <div className="extension-status-copy" role="status" aria-live="polite"><strong>{statusTitle}</strong><p>{statusDescription}</p></div>
      <button className="secondary-button" disabled={connection.isFetching} onClick={recheck}>{connection.isFetching ? '检查中…' : '重新检查'}</button>
      <small>{connection.error ? '上次检查未成功' : connection.dataUpdatedAt ? `状态自动更新 · 上次检查 ${new Date(connection.dataUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '状态会自动更新'}</small>
    </div>
    {needsReload && <p className="extension-update-tip">浏览器中的插件与已准备的版本不同。如果刚更新过插件，请在浏览器扩展页找到 Blade，点击“重新加载”。</p>}
    {!connected && <>
      <ol className="extension-flow" aria-label="浏览器连接流程">
        {['准备插件', '浏览器加载', '登录连接'].map((label, index) => <li key={label} data-state={index === 0 && prepared ? 'done' : index === (prepared ? 1 : 0) ? 'current' : 'waiting'} aria-current={index === (prepared ? 1 : 0) ? 'step' : undefined}><span>{index === 0 && prepared ? <Check size={13} /> : index + 1}</span>{label}{index < 2 && <ChevronRight className="extension-flow-arrow" size={15} aria-hidden="true" />}</li>)}
      </ol>
      {guide}
    </>}
    {notice && <p role="status" className="extension-action-notice">{notice}</p>}{error && <p className="error" role="alert">{error}</p>}
    <details className="extension-more"><summary>{connected ? '查看安装步骤与连接帮助' : '已安装，仍未连接？'}</summary>
      {connected && guide}
      <ul><li>确认浏览器扩展页中的 Blade 已启用。</li><li>打开 Blade 插件，确认登录的是客户端正在使用的账号。</li><li>如果刚更新过插件，在扩展页点击 Blade 卡片上的“重新加载”，再检查连接。</li></ul>
      <button className="secondary-button" disabled={connection.isFetching} onClick={recheck}>重新检查连接</button>
    </details>
    {native && <details className="extension-more"><summary>插件文件与其他设置</summary>
      {files.data?.folder && <p>插件文件夹<code className="extension-folder">{files.data.folder}</code></p>}
      <div className="browser-extension-actions">
        <button className="secondary-button" disabled={!prepared || preparing} onClick={() => action(() => desktop!.copyExtensionFolder(), '插件文件夹位置已复制。')}>复制文件夹位置</button>
        <button className="secondary-button" disabled={!prepared || preparing} onClick={() => action(() => desktop!.openExtensionFolder())}>打开文件夹</button>
        <button className="secondary-button" disabled={preparing} onClick={() => prepare.mutate()}>{preparing ? '正在准备…' : '重新准备插件'}</button>
      </div>
      <p>仅在更换服务地址后：打开浏览器中的 Blade 插件设置，修改为客户端正在使用的地址，再重新登录。</p>
    </details>}
  </section>;
}
