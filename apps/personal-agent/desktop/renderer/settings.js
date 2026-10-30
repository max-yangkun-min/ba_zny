const desktop = window.personalAgentDesktop;
const byId = id => document.getElementById(id);
const labels = { unpaired: '尚未配对', paused: '已暂停', idle: '等待连接', connecting: '正在连接', connected: '已连接', disconnected: '已断开', failed: '连接失败' };
const updateLabels = { unavailable: '当前构建不支持更新', idle: '等待检查', checking: '正在检查更新…', downloading: '正在下载更新…', ready: '安装包已下载，等待你确认更新', current: '已是最新版本', error: '更新检查失败' };
const descriptions = {
  unpaired: ['把这台电脑交给助手帮忙', '登录后客户端会自动连接这台电脑。'],
  paused: ['本机访问已暂停', '助手暂时无法操作这台电脑，你的云端任务仍在继续。'],
  connected: ['这台电脑，已准备就绪', '告诉助手你想做什么，它会按你的指示在本机操作。'],
  connecting: ['正在连接你的电脑', '正在建立连接，请稍候。你也可以随时暂停。'],
  failed: ['连接暂时没有完成', '检查网络后重试，或重新登录个人助手。'],
};
let busy = false;
let needsLogin = true;
let initialized = false;
async function refresh() {
  try {
    const state = await desktop.status();
    const updates = state.updates || { enabled: true, available: false, state: 'unavailable' };
    if (!initialized) {
      byId('server').value = state.serverUrl;
      byId('serviceSettings').open = !state.serverUrl;
      initialized = true;
    }
    const [title, detail] = descriptions[state.state] || ['等待重新连接', '点击重新连接，让助手继续帮忙。'];
    needsLogin = !state.loggedIn;
    byId('connectionCard').dataset.state = state.state;
    byId('state').textContent = labels[state.state] || '等待连接';
    byId('connectionTitle').textContent = title;
    byId('detail').textContent = state.detail || (state.state === 'unpaired' && state.loggedIn ? '已确认登录，正在自动连接这台电脑。' : detail);
    byId('serviceHost').textContent = state.serverUrl || '先连接你已部署的个人助手';
    byId('step-service').className = state.serverUrl ? 'done' : 'active';
    byId('step-login').className = state.loggedIn ? 'done' : state.serverUrl ? 'active' : '';
    byId('step-pair').className = state.state === 'connected' ? 'done' : state.loggedIn ? 'active' : '';
    byId('pair').textContent = state.state === 'paused' ? '恢复本机连接 →' : state.paired ? '重新连接 →' : state.loggedIn ? '连接这台电脑 →' : '打开助手并登录 →';
    byId('pair').hidden = ['connected', 'connecting'].includes(state.state);
    byId('pair').disabled = busy || !state.serverUrl;
    byId('pause').hidden = !state.paired || state.state === 'paused';
    byId('pause').disabled = busy;
    byId('forget').hidden = !state.paired;
    byId('forget').disabled = busy;
    byId('open').disabled = busy || !state.serverUrl;
    byId('retry').disabled = busy || !state.serverUrl;
    byId('autostart').checked = state.autoStart;
    byId('autostart').disabled = busy || !state.autoStartAvailable;
    byId('autoConnect').checked = state.autoConnect;
    byId('autoConnect').disabled = busy;
    byId('autoUpdate').checked = updates.enabled;
    byId('autoUpdate').disabled = busy || !updates.available;
    const updateProgress = updates.state === 'downloading' && typeof updates.percent === 'number' ? ` ${updates.percent}%` : '';
    const nextVersion = updates.nextVersion ? `（${updates.nextVersion}）` : '';
    byId('updateStatus').textContent = `更新状态：${updateLabels[updates.state] || '未知'}${updateProgress}${nextVersion}`;
    byId('checkUpdate').disabled = busy || !updates.available;
    byId('installUpdate').hidden = updates.state !== 'ready';
    byId('installUpdate').disabled = busy;
    byId('startupHint').textContent = state.autoStartAvailable ? '自动启动会保留你上次的暂停设置。' : '安装后的 Windows 客户端支持此选项。';
  } catch { showMessage('无法读取客户端状态，请重新打开设置。'); }
}
function showMessage(text) { byId('message').textContent = text; byId('message').hidden = !text; }
async function act(task, button) {
  if (busy) return;
  busy = true; showMessage('');
  const original = button?.textContent;
  if (button) button.textContent = '正在处理…';
  document.querySelectorAll('button,input').forEach(element => { element.disabled = true; });
  try { await task(); }
  catch (error) { showMessage(error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')); }
  finally {
    busy = false;
    if (button) button.textContent = original;
    document.querySelectorAll('button,input').forEach(element => { element.disabled = false; });
    await refresh();
  }
}
byId('save').onclick = event => act(async () => { await desktop.setServer(byId('server').value); byId('serviceSettings').open = false; }, event.currentTarget);
byId('retry').onclick = event => act(() => desktop.retry(), event.currentTarget);
byId('open').onclick = () => act(() => desktop.openAssistant());
byId('pair').onclick = event => act(() => needsLogin ? desktop.openAssistant() : desktop.pair(), event.currentTarget);
byId('pause').onclick = event => act(() => desktop.pause(), event.currentTarget);
byId('forget').onclick = event => act(() => desktop.forget(), event.currentTarget);
byId('checkUpdate').onclick = event => act(() => desktop.checkUpdate(), event.currentTarget);
byId('installUpdate').onclick = event => act(() => desktop.installUpdate(), event.currentTarget);
for (const [id, method] of [['autostart', 'setAutoStart'], ['autoConnect', 'setAutoConnect'], ['autoUpdate', 'setAutoUpdate']]) {
  byId(id).onchange = event => { const enabled = event.target.checked; void act(() => desktop[method](enabled)); };
}
void refresh(); setInterval(() => { if (!busy) void refresh(); }, 2000);
