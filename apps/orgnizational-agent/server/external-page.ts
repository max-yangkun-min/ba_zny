import type { ExternalConfirmation } from '../shared/external.js';

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]!));
}

/** 外部的人不需要登录；链接本身就是凭证。页面只展示这一条确认。 */
export function renderConfirmationPage(info: ExternalConfirmation | null, token: string) {
  const title = info ? `${info.workbenchName} · 确认` : '确认链接无效';
  const confirmed = info?.status === 'confirmed';
  const body = !info
    ? `<div class="card"><h1>链接无效或已过期</h1><p>请让发起人重新生成一条确认链接。</p></div>`
    : `<div class="card">
        <div class="eyebrow">外部确认</div>
        <h1>${escapeHtml(info.workbenchName)}</h1>
        <p class="item">${escapeHtml(info.itemTitle)}</p>
        <div class="who"><b>${escapeHtml(info.actor)}</b><span>${escapeHtml(info.role)}</span></div>
        ${confirmed
          ? `<div class="done">✓ 已确认</div><p class="hint">确认结果已回传给发起人，不需要再操作。</p>`
          : `<p class="hint">确认这一步完成后，流程会继续往下走。</p><button id="confirm">确认完成</button><p id="error" class="error"></p>`}
      </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f2ee; color: #202124; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 24px; }
  .card { width: min(460px, 100%); background: #fff; border: 1px solid #e2e1dc; border-radius: 16px; padding: 28px; box-shadow: 0 12px 40px rgba(25, 30, 45, .06); }
  .eyebrow { color: #5b6b9a; font-size: 12px; font-weight: 600; letter-spacing: .08em; }
  h1 { margin: 6px 0 4px; font-size: 22px; }
  .item { margin: 0 0 18px; color: #6b6f76; }
  .who { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; background: #f7f7f5; border-radius: 10px; margin-bottom: 16px; }
  .who b { font-size: 17px; }
  .who span { color: #6b6f76; font-size: 13px; }
  .hint { color: #6b6f76; font-size: 13px; }
  button { width: 100%; margin-top: 10px; padding: 11px; border: 0; border-radius: 9px; background: #31418f; color: #fff; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .done { margin: 18px 0 6px; padding: 12px; border-radius: 10px; background: #e9f5ec; color: #256b3b; font-weight: 600; text-align: center; }
  .error { color: #a33a32; font-size: 13px; min-height: 20px; }
</style>
</head>
<body>
${body}
<script>
  const token = ${JSON.stringify(token)};
  const button = document.getElementById('confirm');
  if (button) button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const response = await fetch('/api/external/confirm/' + encodeURIComponent(token), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('确认失败，请重试');
      location.reload();
    } catch (error) {
      const node = document.getElementById('error');
      if (node) node.textContent = error.message;
      button.disabled = false;
    }
  });
</script>
</body>
</html>`;
}

export function renderPointConfirmationPage(input: {
  workbenchName: string;
  itemTitle: string;
  label: string;
  description: string;
  actor: string;
  role: string;
  workbenchId: string;
  pointId: string;
  itemId: string;
  token: string;
  confirmed: boolean;
}) {
  const body = input.confirmed
    ? `<div class="done">✓ 已确认</div><p class="hint">这个确认点已经完成，不需要再操作。</p>`
    : `<div class="who"><b>${escapeHtml(input.actor)}</b><span>${escapeHtml(input.role)}</span></div>
       <p class="hint">${escapeHtml(input.description || '请确认这一步的结果。')}</p>
       <p class="hint">确认后，流程会继续往下走。</p>
       <button id="confirm">确认完成</button><p id="error" class="error"></p>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(input.workbenchName)} · 确认</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f2ee; color: #202124; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 24px; }
  .card { width: min(460px, 100%); background: #fff; border: 1px solid #e2e1dc; border-radius: 16px; padding: 28px; box-shadow: 0 12px 40px rgba(25, 30, 45, .06); }
  .eyebrow { color: #5b6b9a; font-size: 12px; font-weight: 600; letter-spacing: .08em; }
  h1 { margin: 6px 0 4px; font-size: 22px; }
  .item { margin: 0 0 12px; color: #6b6f76; }
  .who { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; background: #f7f7f5; border-radius: 10px; margin-bottom: 10px; }
  .who b { font-size: 17px; }
  .who span { color: #6b6f76; font-size: 13px; }
  .hint { color: #6b6f76; font-size: 13px; }
  button { width: 100%; margin-top: 10px; padding: 11px; border: 0; border-radius: 9px; background: #31418f; color: #fff; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .done { margin: 18px 0 6px; padding: 12px; border-radius: 10px; background: #e9f5ec; color: #256b3b; font-weight: 600; text-align: center; }
  .error { color: #a33a32; font-size: 13px; min-height: 20px; }
</style>
</head>
<body>
<div class="card">
  <div class="eyebrow">外部确认</div>
  <h1>${escapeHtml(input.workbenchName)}</h1>
  <p class="item">${escapeHtml(input.itemTitle)} · ${escapeHtml(input.label)}</p>
  ${body}
</div>
<script>
  const button = document.getElementById('confirm');
  if (button) button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const response = await fetch('/api/workbench/${encodeURIComponent(input.workbenchId)}/confirmations/${encodeURIComponent(input.pointId)}/${encodeURIComponent(input.itemId)}/${encodeURIComponent(input.token)}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('确认失败，请重试');
      location.reload();
    } catch (error) {
      const node = document.getElementById('error');
      if (node) node.textContent = error.message;
      button.disabled = false;
    }
  });
</script>
</body>
</html>`;
}
