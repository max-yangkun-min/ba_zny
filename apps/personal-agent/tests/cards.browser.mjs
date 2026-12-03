// Production UI and real PA HTTP/SQLite. Assistant replies are fixtures.
// Run from apps/personal-agent after pnpm build:
// pnpm exec tsx tests/cards.browser.mjs --no-listen
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createApp } from '../server/index.ts';
const require = createRequire(new URL('../../../web/e2e-sdk/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');

const directory = mkdtempSync(join(tmpdir(), 'pa-cards-browser-'));
const output = resolve(process.env.PA_CARDS_EVIDENCE_DIR ?? '/tmp/pa-cards-evidence');
mkdirSync(output, { recursive: true });
const config = { dataDir: directory, baUrl: 'http://ba.invalid', publicUrl: 'http://127.0.0.1', port: 0 };
const { app, engine, store } = await createApp(config);
engine.wake = () => {};
engine.prepareMain = () => {};
store.saveUser({ id: 'alice', name: '本地验收', avatar: null }, 'test-only');
engine.blade.client = () => ({
  json: async () => ({ connectors: [] }),
  auth: { getMe: async () => ({ id: 'alice', display_name: '本地验收', is_admin: false }), subaccounts: async () => ({ items: [] }) },
});

const main = store.main('alice');
store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'ba-main', main.id);
const publish = (card, data, content = '') => {
  const prepared = store.cards.prepare('alice', card, data);
  assert.equal(prepared.ok, true, prepared.reason);
  const messageId = store.insertMessage('alice', 'assistant', content, [], { source: main.id });
  store.cards.publish(messageId, prepared);
  return messageId;
};

const decisionCard = store.cards.save('alice', undefined, {
  name: '顺延确认', description: '确认节点是否顺延', trigger: '需要用户确认顺延安排时使用',
  layout: 'decision', fields: [], actions: [{ id: 'agree', label: '同意顺延', text: '同意顺延，节点改到 12-07' }],
});
const decisionMessage = publish(decisionCard.id, { items: [{ title: '营房屋面防水：明后天有雨', detail: '建议顺延 2 天', badge: 'warn' }] }, '有 1 件事要你定：');
// Metrics and the extra layouts live in the market, so install them first; the
// market install path is exercised on its own page further down.
for (const key of ['metrics', 'milestone', 'budget']) store.cards.install('alice', key);
const builtins = store.cards.list('alice');
const stepsCard = builtins.find(card => card.definition.layout === 'steps').id;
const tableCard = builtins.find(card => card.definition.layout === 'table').id;
const metricsCard = builtins.find(card => card.definition.layout === 'metrics').id;
const timelineCard = builtins.find(card => card.definition.layout === 'timeline').id;
const collectCard = builtins.find(card => card.definition.layout === 'collect').id;
publish(stepsCard, { steps: [{ name: '读取项目变更', status: 'done' }, { name: '汇总施工日志', status: 'running', detail: '9 份里 8 份' }, { name: '生成日报', status: 'pending' }] });
publish(tableCard, { columns: ['项目', '阶段', '进度'], rows: [['营区道路改造', '主体施工', '62%'], ['综合仓库扩建', '基础施工', '18%']] });
publish(metricsCard, { items: [{ name: '车辆', value: 9, total: 14, unit: '辆可用', segments: [{ label: '可用', value: 9, badge: 'ok' }, { label: '出车', value: 3, badge: 'accent' }, { label: '维保', value: 2, badge: 'warn' }] }] });
publish(timelineCard, { entries: [{ time: '22:00', category: '汇总', text: '开始值守，白班人员已离岗' }, { time: '22:02', category: '质检', text: '综合仓库施工日志仍缺失', badge: 'warn' }] });
const historyDecision = publish(decisionCard.id, { items: [{ title: '历史消息里的卡片' }] });
const collectMessage = publish(collectCard, {
  intro: '登记一下进场信息',
  fields: [{ key: 'name', label: '姓名', required: true }, { key: 'plate', label: '车牌' }],
});

const base = await app.listen({ host: '127.0.0.1', port: 0 });
config.publicUrl = base;
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
await context.addCookies([{ name: 'pa_session', value: store.login('alice', 'alice', true), url: base }]);
const page = await context.newPage();
page.setDefaultTimeout(6000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const result = {};
try {
  await page.goto(base);

  // All five layouts render inside the message column.
  for (const layout of ['decision', 'steps', 'table', 'metrics', 'timeline']) {
    await expect(page.locator(`.chat-card.layout-${layout}`).first()).toBeVisible();
  }
  result.renderedLayouts = await page.locator('.chat-card').count();

  // Explainer text sits under the card body.  await expect(page.locator(`#message-${decisionMessage}`)).toContainText('有 1 件事要你定：');
  // The card shows its content, not the card type name; the name stays available
  // to screen readers through the section label.
  await expect(page.locator(`#message-${decisionMessage} .chat-card`)).toHaveAttribute('aria-label', '顺延确认');
  await expect(page.locator(`#message-${decisionMessage} .chat-card`)).not.toContainText('顺延确认');
  await expect(page.locator(`#message-${historyDecision} .chat-card`)).not.toContainText('顺延确认');

  // Clicking an action sends its bound text as a user message.
  const card = page.locator(`#message-${decisionMessage} .chat-card`);
  await card.getByRole('button', { name: '同意顺延' }).click();
  await expect(card.locator('.chat-card-status')).toContainText('已发送：同意顺延');
  await expect(page.locator('.message.user').filter({ hasText: '同意顺延，节点改到 12-07' })).toHaveCount(1);
  assert.equal(store.all("SELECT id FROM messages WHERE role='user' AND content='同意顺延，节点改到 12-07'").length, 1);
  // The action cannot be triggered twice.
  await expect(card.getByRole('button', { name: '同意顺延' })).toBeDisabled();
  result.answered = true;

  // A collect card is filled in place; submitting becomes one ordinary chat
  // message back to the assistant, and the answers cannot be edited again.
  const collect = page.locator(`#message-${collectMessage} .chat-card`);
  await expect(collect.locator('input')).toHaveCount(2);
  await collect.getByLabel('姓名 *').fill('张三');
  await collect.getByLabel('车牌').fill('京A12345');
  await collect.getByRole('button', { name: '提交' }).click();
  await expect(collect.locator('.chat-card-status')).toContainText('已提交');
  await expect(page.locator('.message.user').filter({ hasText: '姓名：张三' })).toHaveCount(1);
  assert.equal(store.all("SELECT id FROM messages WHERE role='user' AND content=?", '姓名：张三\n车牌：京A12345').length, 1);
  await expect(collect.locator('input').first()).toBeDisabled();
  await expect(collect.getByRole('button', { name: '提交' })).toHaveCount(0);
  result.collectSubmitted = true;

  // Refresh keeps the answered state.
  await page.reload();
  const reloaded = page.locator(`#message-${decisionMessage} .chat-card`);
  await expect(reloaded.locator('.chat-card-status')).toContainText('已发送：同意顺延');
  await expect(reloaded.getByRole('button', { name: '同意顺延' })).toBeDisabled();
  result.refreshKeptAnswer = true;

  // Settings lists system cards as untouchable and the rest as manageable.
  await page.getByRole('button', { name: '设置' }).first().click();
  await page.getByRole('button', { name: '卡片' }).click();
  await expect(page.locator('.cards-system li')).toHaveCount(4);
  await expect(page.locator('.cards-system')).toContainText('不可关闭');
  await expect(page.locator('.cards-grid li').filter({ hasText: '决策卡' })).toBeVisible();
  await expect(page.locator('.cards-grid li').filter({ hasText: '顺延确认' }).locator('.cards-origin.custom')).toHaveText('自定义');
  await expect(page.locator('.cards-grid li').filter({ hasText: '决策卡' }).locator('.cards-origin.builtin')).toHaveText('内置');
  // Two columns, so the list does not turn into one long page.
  const columns = await page.locator('.cards-grid').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length);
  assert.equal(columns, 2);
  result.cardsTwoColumns = true;
  result.originBadges = true;
  // Built-ins cannot be edited or deleted, so those controls must not appear.
  const builtinRow = page.locator('.cards-grid li').filter({ hasText: '进度卡' });
  await expect(builtinRow.getByRole('button', { name: '用对话修改' })).toHaveCount(0);
  await expect(builtinRow.locator('.cards-delete')).toHaveCount(0);
  await expect(page.locator('.cards-grid li').filter({ hasText: '顺延确认' }).getByRole('button', { name: '用对话修改' })).toHaveCount(1);
  result.builtinReadOnly = true;

  // Disabling a card stops new publications but leaves history alone.
  const decisionRow = page.locator('.cards-grid li').filter({ hasText: '决策卡' });
  await decisionRow.getByRole('checkbox').click();
  await expect(decisionRow.locator('.cards-switch')).toContainText('已停用');
  assert.equal(store.cards.get('alice', builtins.find(card => card.definition.layout === 'decision').id).enabled, false);
  result.disabled = true;

  // Deleting a custom card keeps its historical message rendering.
  const customRow = page.locator('.cards-grid li').filter({ hasText: '顺延确认' });
  await customRow.getByRole('button', { name: '删除卡片：顺延确认' }).click();
  await customRow.getByRole('button', { name: '确认删除' }).click();
  await expect(page.locator('.cards-grid li').filter({ hasText: '顺延确认' })).toHaveCount(0);

  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator(`#message-${historyDecision} .chat-card`)).toBeVisible();
  result.historyKeptAfterDelete = true;

  // "以对话新建/修改" prefills the composer rather than opening a form.
  await page.getByRole('button', { name: '设置' }).first().click();
  await page.getByRole('button', { name: '卡片' }).click();
  await page.getByRole('button', { name: '用对话新建' }).click();
  await expect(page.getByRole('textbox', { name: '给助手发消息' })).toHaveValue(/帮我新建一张对话卡片/);
  result.askedThroughChat = true;

  // "发一句试试" sends the sentence straight into the main conversation.
  await page.getByRole('button', { name: '设置' }).first().click();
  await page.getByRole('button', { name: '卡片' }).click();
  const probe = page.getByRole('textbox', { name: '描述你想看到的卡片' });
  await probe.fill('用卡片问我屋面防水要不要顺延');
  await page.locator('.cards-probe').getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.cards-probe-sent')).toContainText('已发到对话');
  await expect(probe).toHaveValue('');
  await expect.poll(() => store.all("SELECT id FROM messages WHERE role='user' AND content='用卡片问我屋面防水要不要顺延'").length).toBe(1);
  result.probedFromSettings = true;

  // Naming a card in the probe pins it explicitly.
  await page.getByRole('combobox', { name: '指定用哪张卡片' }).selectOption('清单卡');
  await probe.fill('列出本周的付款节点');
  await page.locator('.cards-probe').getByRole('button', { name: '发送' }).click();
  await expect.poll(() => store.all("SELECT id FROM messages WHERE role='user' AND content=?", '用「清单卡」这张卡片：列出本周的付款节点').length).toBe(1);
  result.pinnedCardProbe = true;

  // Each row can render its card straight into the chat, with no model round trip.
  const probeRow = page.locator('.cards-grid li').filter({ hasText: '记录卡' });
  await probeRow.getByRole('button', { name: '查看卡片详情：记录卡' }).click();
  await expect(page.locator('.card-detail-preview-stage .chat-card')).toBeVisible();
  await page.getByRole('button', { name: '发到对话看看' }).click();
  await expect(page.locator('.card-detail-actions')).toContainText('已发到对话');
  await expect.poll(() => store.all("SELECT id FROM messages WHERE role='assistant' AND id IN (SELECT message_id FROM message_cards)").length).toBeGreaterThanOrEqual(7);
  await page.getByRole('button', { name: '回到卡片列表' }).click();
  result.rowProbe = true;

  // The detail page shows the definition read-only, previews it, and can send the sample.
  await page.locator('.cards-grid li').filter({ hasText: '决策卡' }).getByRole('button', { name: '决策卡', exact: true }).click();
  await expect(page.locator('.card-detail-list')).toContainText('什么时候用');
  await expect(page.locator('.card-detail-preview-stage .chat-card')).toBeVisible();
  // The sample is edited as a form, not as JSON.
  await page.getByRole('button', { name: '填写示例数据' }).click();
  await page.getByLabel('这件事').fill('仓库扩建滞后 11 天');
  await page.getByLabel('说明').fill('施工方连续三天没传日志');
  await expect(page.locator('.card-detail-preview-stage')).toContainText('仓库扩建滞后 11 天');
  await page.getByRole('button', { name: '再加一件事' }).click();
  await expect(page.getByLabel('这件事')).toHaveCount(2);
  await page.getByLabel('删除这一条').nth(1).click();
  await expect(page.getByLabel('这件事')).toHaveCount(1);
  await page.getByRole('button', { name: '保存示例数据' }).click();
  const decisionSample = () => {
    const card = store.cards.list('alice').find(item => item.builtin === 'decision');
    return JSON.stringify(card?.definition.sample ?? null);
  };
  await expect.poll(decisionSample).toContain('仓库扩建滞后 11 天');
  result.samplePreview = true;

  const before = store.all("SELECT id FROM messages WHERE role='assistant' AND id IN (SELECT message_id FROM message_cards)").length;
  await page.getByRole('button', { name: '发到对话看看' }).click();
  await expect(page.locator('.card-detail-actions')).toContainText('已发到对话');
  await expect.poll(() => store.all("SELECT id FROM messages WHERE role='assistant' AND id IN (SELECT message_id FROM message_cards)").length).toBe(before + 1);
  result.sentSample = true;

  // Clearing the title leaves the layout without its required content, and the
  // server says so in plain language instead of a schema dump.
  await page.getByLabel('这件事').fill('');
  await page.getByRole('button', { name: '保存示例数据' }).click();
  await expect(page.locator('.card-detail-error')).toBeVisible();
  result.rejectedBadSample = true;
  await page.getByRole('button', { name: '回到卡片列表' }).click();
  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.message.user').filter({ hasText: '用卡片问我屋面防水要不要顺延' })).toHaveCount(1);

  // The market is its own page with a real URL; installing and uninstalling
  // there is the same state the settings list reads.
  await page.goto(`${base}/cards/market`);
  await expect(page.getByRole('heading', { name: '卡片市场' })).toBeVisible();
  const total = await page.locator('.card-market-item').count();
  assert.ok(total >= 20, `市场卡片数量 ${total}`);
  const ticketItem = page.locator('.card-market-item').filter({ hasText: '票据核对卡' });
  await ticketItem.getByRole('button', { name: '安装' }).click();
  await expect(ticketItem.getByRole('button', { name: '卸载' })).toBeVisible();
  assert.ok(store.cards.list('alice').some(card => card.builtin === 'receipts'));
  await ticketItem.getByRole('button', { name: '卸载' }).click();
  await expect(ticketItem.getByRole('button', { name: '安装' })).toBeVisible();
  assert.equal(store.cards.list('alice').some(card => card.builtin === 'receipts'), false);
  // Filtering keeps the grid scoped to one section.
  await page.getByRole('button', { name: '看数字' }).click();
  await expect(page.locator('.card-market-item')).not.toHaveCount(total);
  await page.screenshot({ path: join(output, 'card-market.png'), fullPage: false });
  result.marketInstalls = true;
  await page.goto(base);

  await page.screenshot({ path: join(output, 'cards.png'), fullPage: false });
  assert.deepEqual(errors, []);
} finally {
  await context.close(); await browser.close(); await app.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
