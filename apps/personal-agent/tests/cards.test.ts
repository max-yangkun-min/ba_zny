import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { CardError } from '../server/cards.js';
import { CARD_ARCHIVE_DATA_FILE, CARD_ARCHIVE_META_FILE, createZip, readZip } from '../server/card-archive.js';
import { BUILTIN_CARDS, CARD_LAYOUTS, DEFAULT_INSTALLED, cardDataSchema, cardText, previewCardData } from '../shared/cards.js';
import { TEST_BA_URL } from './support.js';
import { MAIN_TOOLS, WORKER_TOOLS } from '../server/tools.js';

function makeStore() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-cards-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'u1', name: '用户一', avatar: null }, 'ba-u1');
  store.saveUser({ id: 'u2', name: '用户二', avatar: null }, 'ba-u2');
  return { store, cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const draft = {
  name: '报销核对', description: '核对票据是否符合标准', trigger: '报销票据与标准不一致时使用',
  layout: 'table' as const, fields: [{ key: 'column', label: '列', type: 'text' as const, required: true }], actions: [],
};

test('内置卡片只默认安装一部分，其余留在市场', () => {
  const { store, cleanup } = makeStore();
  try {
    const cards = store.cards.list('u1');
    assert.deepEqual(cards.map(card => card.builtin), [...DEFAULT_INSTALLED]);
    assert.ok(cards.every(card => card.enabled));
    // Second read does not duplicate them.
    assert.equal(store.cards.list('u1').length, cards.length);
    // The market lists everything, and only the default set is installed.
    const market = store.cards.market('u1');
    assert.equal(market.length, BUILTIN_CARDS.length);
    assert.deepEqual(market.filter(card => card.installed).map(card => card.key), [...DEFAULT_INSTALLED]);
  } finally { cleanup(); }
});

test('市场里可以安装和卸载内置卡片，卸载不影响已发布的消息', () => {
  const { store, cleanup } = makeStore();
  try {
    const main = store.main('u1');
    const uninstalled = BUILTIN_CARDS.find(card => !(DEFAULT_INSTALLED as readonly string[]).includes(card.key))!;
    // Uninstalled cards cannot be published yet.
    assert.equal(store.cards.prepare('u1', uninstalled.key, { items: [{ title: 'x' }] }).ok, false);

    const installed = store.cards.install('u1', uninstalled.key);
    assert.equal(installed.builtin, uninstalled.key);
    assert.equal(installed.enabled, true);
    assert.ok(store.cards.list('u1').some(card => card.builtin === uninstalled.key));

    // A published message keeps rendering after the card leaves the list.
    const prepared = store.cards.prepare('u1', uninstalled.key, uninstalled.definition.layout === 'table' ? { columns: ['列'], rows: [['值']] } : { items: [{ title: '历史' }] });
    assert.equal(prepared.ok, true, (prepared as any).reason);
    const messageId = store.insertMessage('u1', 'assistant', '', [], { source: main.id });
    store.cards.publish(messageId, prepared as any);

    store.cards.uninstall('u1', uninstalled.key);
    assert.equal(store.cards.list('u1').some(card => card.builtin === uninstalled.key), false);
    assert.equal(store.cards.prepare('u1', uninstalled.key, { items: [{ title: 'x' }] }).ok, false);
    assert.ok(store.cards.messageCard(messageId));
    // Reading the list again must not silently reinstall it.
    assert.equal(store.cards.list('u1').some(card => card.builtin === uninstalled.key), false);
    // Reinstalling keeps the same card id so older messages still resolve.
    assert.equal(store.cards.install('u1', uninstalled.key).id, installed.id);
  } finally { cleanup(); }
});

test('另一用户的卡片互不可见', () => {
  const { store, cleanup } = makeStore();
  try {
    const card = store.cards.save('u1', undefined, draft);
    assert.equal(store.cards.list('u2').length, DEFAULT_INSTALLED.length);
    assert.throws(() => store.cards.get('u2', card.id), (error: any) => error instanceof CardError && error.code === 'NOT_FOUND');
    assert.throws(() => store.cards.setEnabled('u2', card.id, false), (error: any) => error.code === 'NOT_FOUND');
  } finally { cleanup(); }
});

test('在外层事务里建卡不会开第二个事务，失败时连带回滚', () => {
  const { store, cleanup } = makeStore();
  try {
    // Tool execution and UI events already hold a transaction open; card writes
    // used to BEGIN again and fail with "cannot start a transaction within a
    // transaction".
    const card = store.transaction(() => store.cards.save('u1', undefined, draft));
    assert.equal(card.revision, 1);
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM card_type_versions WHERE card_type_id=?', card.id)!.n, 1);

    assert.throws(() => store.transaction(() => {
      store.cards.save('u1', undefined, { ...draft, name: '会被回滚的卡片' });
      throw new Error('外层失败');
    }), /外层失败/);
    assert.equal(store.cards.list('u1').some(item => item.definition.name === '会被回滚的卡片'), false);
    assert.equal(store.inTransaction, false);
    // The store keeps working after the rollback.
    assert.ok(store.cards.save('u1', undefined, draft).id);
  } finally { cleanup(); }
});

test('修改生成新版本，内置卡片拒绝修改和删除', () => {
  const { store, cleanup } = makeStore();
  try {
    const card = store.cards.save('u1', undefined, draft);
    assert.equal(card.revision, 1);
    const updated = store.cards.save('u1', card.id, { ...draft, description: '新的说明' });
    assert.equal(updated.revision, 2);
    assert.equal(updated.definition.description, '新的说明');
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM card_type_versions WHERE card_type_id=?', card.id)!.n, 2);
    // Unchanged content does not burn a revision.
    assert.equal(store.cards.save('u1', card.id, updated.definition).revision, 2);

    const builtin = store.cards.list('u1').find(item => item.builtin)!;
    assert.throws(() => store.cards.save('u1', builtin.id, draft), (error: any) => error.code === 'FORBIDDEN');
    assert.throws(() => store.cards.remove('u1', builtin.id), (error: any) => error.code === 'FORBIDDEN');
  } finally { cleanup(); }
});

test('内置卡片可以停用，自定义卡片可以删除', () => {
  const { store, cleanup } = makeStore();
  try {
    const builtin = store.cards.list('u1').find(item => item.builtin)!;
    assert.equal(store.cards.setEnabled('u1', builtin.id, false).enabled, false);
    assert.equal(store.cards.setEnabled('u1', builtin.id, true).enabled, true);

    const card = store.cards.save('u1', undefined, draft);
    store.cards.remove('u1', card.id);
    assert.equal(store.cards.list('u1').some(item => item.id === card.id), false);
  } finally { cleanup(); }
});

test('重置清除自定义卡片，内置卡片回到默认启用', () => {
  const { store, cleanup } = makeStore();
  try {
    const card = store.cards.save('u1', undefined, draft);
    const builtin = store.cards.list('u1').find(item => item.builtin)!;
    store.cards.setEnabled('u1', builtin.id, false);
    // Reset runs in a transaction that recreates the main conversation.
    store.transaction(() => {
      store.run('DELETE FROM card_types WHERE owner=?', 'u1');
    });
    assert.equal(store.cards.list('u1').some(item => item.id === card.id), false);
    assert.ok(store.cards.list('u1').every(item => item.enabled));
  } finally { cleanup(); }
});

test('发布前校验：停用、不存在和数据不符都给出可读原因', () => {
  const { store, cleanup } = makeStore();
  try {
    const decision = store.cards.install('u1', 'decision');
    const ok = store.cards.prepare('u1', decision.id, { items: [{ title: '顺延屋面防水' }] });
    assert.equal(ok.ok, true);

    const missing = store.cards.prepare('u1', '不存在的卡片', {});
    assert.equal(missing.ok, false);
    assert.match((missing as any).reason, /不存在/);

    const wrong = store.cards.prepare('u1', decision.id, { items: [] });
    assert.equal(wrong.ok, false);
    assert.match((wrong as any).reason, /卡片数据不符合/);

    store.cards.setEnabled('u1', decision.id, false);
    const disabled = store.cards.prepare('u1', decision.id, { items: [{ title: 'x' }] });
    assert.equal(disabled.ok, false);
    assert.match((disabled as any).reason, /已停用/);
  } finally { cleanup(); }
});

test('卡片附件只认当前用户的文件，发布时快照文件名', async () => {
  const { store, cleanup } = makeStore();
  try {
    const main = store.main('u1');
    const file = await store.saveFile('u1', '现场照片.png', 'image/png', Buffer.from('png'), main.id);
    const brief = store.cards.install('u1', 'brief');

    const ok = store.cards.prepare('u1', brief.id, { text: '营区东侧积水', file: { id: file.id } });
    assert.equal(ok.ok, true);
    // Metadata comes from the stored file, not from what the model wrote.
    const prepared = ok as { data: { file: { id: string; name: string; mime: string; size: number } } };
    assert.deepEqual({ ...prepared.data.file }, { id: file.id, name: '现场照片.png', mime: 'image/png', size: 3 });

    // A file id alone is enough; name and mime are not trusted from the model.
    const fake = store.cards.prepare('u1', brief.id, { text: 'x', file: { id: file.id, name: '假的.png', mime: 'text/html', size: 1 } });
    assert.equal(fake.ok, true);
    assert.equal((fake as { data: { file: { name: string } } }).data.file.name, '现场照片.png');

    const other = store.cards.prepare('u2', store.cards.install('u2', 'brief').id, { text: 'x', file: { id: file.id } });
    assert.equal(other.ok, false);
    assert.match((other as { reason: string }).reason, /附件不存在或不属于当前用户/);

    const missing = store.cards.prepare('u1', brief.id, { text: 'x', file: { id: 'no-such-file' } });
    assert.equal(missing.ok, false);

    // URLs and workspace paths are not part of the data shape.
    assert.equal(store.cards.prepare('u1', brief.id, { text: 'x', file: { id: 'https://example.com/a.png' } }).ok, false);
    assert.equal((store.cards.prepare('u1', brief.id, { text: 'x', url: 'https://example.com/a.png' }) as any).ok, false);
  } finally { cleanup(); }
});

test('按名称、id 或内置 key 都能解析卡片', () => {
  const { store, cleanup } = makeStore();
  try {
    const decision = store.cards.install('u1', 'decision');
    assert.equal(store.cards.prepare('u1', decision.definition.name, { items: [{ title: 'x' }] }).ok, true);
    assert.equal(store.cards.prepare('u1', decision.id, { items: [{ title: 'x' }] }).ok, true);
    // Models reach for the key they saw in the catalog.
    assert.equal(store.cards.prepare('u1', 'decision', { items: [{ title: 'x' }] }).ok, true);
  } finally { cleanup(); }
});

test('收集卡：只接受声明的字段，必填缺项拒收，提交后变成一条普通消息', () => {
  const { store, cleanup } = makeStore();
  try {
    const main = store.main('u1');
    const card = store.cards.install('u1', 'collect');
    const prepared = store.cards.prepare('u1', card.id, {
      intro: '帮我登记一下进场信息',
      fields: [{ key: 'name', label: '姓名', required: true }, { key: 'plate', label: '车牌' }],
    });
    assert.equal(prepared.ok, true, (prepared as any).reason);
    const messageId = store.insertMessage('u1', 'assistant', '', [], { source: main.id });
    store.cards.publish(messageId, prepared as any);

    // A required field left blank is reported before anything is written.
    assert.throws(() => store.cards.claim('u1', messageId, 'submit', { plate: '京A12345' }),
      (error: any) => error instanceof CardError && /请填写「姓名」/.test(error.message));

    const claimed = store.cards.claim('u1', messageId, 'submit', { name: '张三', plate: '京A12345', injected: '不该出现' });
    assert.equal(claimed.action.text, '姓名：张三\n车牌：京A12345');
    assert.deepEqual((claimed.response as { values?: Record<string, string> }).values, { name: '张三', plate: '京A12345' });

    // The answer cannot be edited or sent twice.
    assert.throws(() => store.cards.claim('u1', messageId, 'submit', { name: '李四' }),
      (error: any) => error instanceof CardError && /已经回复过了/.test(error.message));

    // Other channels see the submitted values, not the empty form.
    const text = store.messageText('u1', messageId)!;
    assert.match(text, /- 姓名：张三/);
    assert.match(text, /已提交/);
  } finally { cleanup(); }
});

test('文本投影保留内容并带上已选项', () => {
  const text = cardText({ name: '决策卡', layout: 'decision' }, { items: [{ title: '顺延', detail: '明后天有雨' }] }, { actionId: 'ok', label: '同意', messageId: 'm', answersAt: '' });
  assert.match(text, /【决策卡】/);
  assert.match(text, /1\. 顺延——明后天有雨/);
  assert.match(text, /已选择：同意/);
  const table = cardText({ name: '清单卡', layout: 'table' }, { columns: ['项目', '进度'], rows: [['道路', '62%']] });
  assert.match(table, /项目 \| 进度/);
  assert.match(table, /道路 \| 62%/);
});

test('示例数据可以配在内置卡片上，不改版本也不影响助手的用法', () => {
  const { store, cleanup } = makeStore();
  try {
    const builtin = store.cards.install('u1', 'decision');
    assert.throws(() => store.cards.save('u1', builtin.id, draft), (error: any) => error.code === 'FORBIDDEN');
    const saved = store.cards.saveSample('u1', builtin.id, { ...builtin.definition, sample: { items: [{ title: '示例事项' }] } });
    assert.deepEqual(saved.definition.sample, { items: [{ title: '示例事项' }] });
    // Debug data is not a behaviour change, so it does not burn a revision.
    assert.equal(saved.revision, builtin.revision);
  } finally { cleanup(); }
});

test('示例数据不符合版式时拒绝保存', () => {
  const { store, cleanup } = makeStore();
  try {
    const builtin = store.cards.install('u1', 'decision');
    assert.throws(() => store.cards.saveSample('u1', builtin.id, { ...builtin.definition, sample: { steps: [] } }), /示例数据不符合/);
  } finally { cleanup(); }
});

test('预览数据：有合法示例用示例，否则用占位内容', () => {
  const withSample = previewCardData({ layout: 'decision', sample: { items: [{ title: '示例事项' }] } });
  assert.deepEqual((withSample as any).items, [{ title: '示例事项' }]);
  const stale = previewCardData({ layout: 'decision', sample: { steps: [{ name: 'x', status: 'done' }] } });
  assert.ok((stale as any).items.length > 0, '过时的示例不能渲染成空白卡片');
  // Every layout has stand-ins, so an empty card never renders as a bare shell.
  for (const layout of CARD_LAYOUTS) assert.ok(cardDataSchema(layout).safeParse(previewCardData({ layout })).success, `${layout} 的占位数据必须符合自己的版式`);
});

test('管家能读卡片目录并发布，改卡片定义的写工具只给执行方', () => {
  // The catalog is what makes a publication correct; only editing is worker work.
  assert.ok(MAIN_TOOLS.includes('card_list') && MAIN_TOOLS.includes('card_capabilities'));
  assert.ok(!(MAIN_TOOLS as readonly string[]).includes('card_save') && !(MAIN_TOOLS as readonly string[]).includes('card_delete'));
  assert.ok(WORKER_TOOLS.includes('card_save') && WORKER_TOOLS.includes('card_delete'));
  assert.ok(MAIN_TOOLS.includes('send_user_message') && WORKER_TOOLS.includes('send_user_message'));
});

test('卡片按用户和市场分目录保存，支持带 meta.json 的 zip 导入导出且无 meta.json 拒绝导入', () => {
  const { store, cleanup } = makeStore();
  try {
    // 市场卡片单独落在 cards/market/<key>/card.json
    assert.equal(existsSync(store.cards.marketFilePath('progress')), true);

    // 用户自研卡片按用户目录保存，且不含 meta.json
    const custom = store.cards.save('u1', undefined, draft);
    assert.equal(existsSync(store.cards.userCardFilePath('u1', custom.id)), true);
    assert.equal(existsSync(join(store.cards.userCardDir('u1', custom.id), CARD_ARCHIVE_META_FILE)), false);

    // 导出 zip 必须携带系统生成的 meta.json 与 card.json
    const exported = store.cards.exportZip('u1', custom.id);
    assert.match(exported.filename, /\.zip$/);
    const entries = readZip(exported.data);
    assert.ok(entries.has(CARD_ARCHIVE_META_FILE));
    assert.ok(entries.has(CARD_ARCHIVE_DATA_FILE));

    // 导入到另一用户：落盘 card.json，不保留 meta.json，且写入 card_types 索引
    const imported = store.cards.importZip('u2', exported.data);
    assert.equal(imported.definition.name, draft.name);
    assert.equal(imported.builtin, null);
    assert.equal(existsSync(store.cards.userCardFilePath('u2', imported.id)), true);
    assert.equal(existsSync(join(store.cards.userCardDir('u2', imported.id), CARD_ARCHIVE_META_FILE)), false);
    assert.ok(store.cards.list('u2').some(card => card.id === imported.id));

    // 没有 meta.json 的 zip 拒绝导入
    const noMetaZip = createZip([{ name: CARD_ARCHIVE_DATA_FILE, data: Buffer.from(JSON.stringify(draft), 'utf8') }]);
    assert.throws(() => store.cards.importZip('u2', noMetaZip), (error: unknown) => error instanceof CardError && error.code === 'BAD_REQUEST' && /meta\.json/.test(error.message));

    // 删除卡片同步删除用户目录文件
    store.cards.remove('u1', custom.id);
    assert.equal(existsSync(store.cards.userCardDir('u1', custom.id)), false);
  } finally { cleanup(); }
});

test('blocks 自由组合版式：支持容器、展示组件、小样式和内嵌表单提交', () => {
  const { store, cleanup } = makeStore();
  try {
    const main = store.main('u1');
    const blocksCard = store.cards.save('u1', undefined, {
      name: '巡检上报卡',
      description: '组合进度、指标与现场表单',
      trigger: '需要查看进度并补充现场填报时使用',
      layout: 'blocks',
      fields: [],
      actions: [],
    });
    const prepared = store.cards.prepare('u1', blocksCard.id, {
      blocks: [
        { type: 'row', align: 'between', children: [{ type: 'title', text: '本周巡检', level: 2 }, { type: 'badge', text: '进行中', tone: 'info' }] },
        { type: 'progress', label: '完成率', value: 85, total: 100, tone: 'success' },
        { type: 'box', title: '现场填报', tone: 'muted', children: [
          { type: 'input', key: 'site', label: '点位', required: true },
          { type: 'select', key: 'level', label: '风险等级', options: ['低', '中', '高'] },
        ] },
      ],
      submitLabel: '上报结果',
    });
    assert.equal(prepared.ok, true, (prepared as any).reason);
    const messageId = store.insertMessage('u1', 'assistant', '', [], { source: main.id });
    store.cards.publish(messageId, prepared as any);

    // 必填表单项缺失时拒收
    assert.throws(() => store.cards.claim('u1', messageId, 'submit', { level: '低' }), /请填写「点位」/);

    // 提交成功并生成文本投影
    const claimed = store.cards.claim('u1', messageId, 'submit', { site: '东区配电房', level: '中', extra: '忽略' });
    assert.equal(claimed.action.label, '上报结果');
    assert.equal(claimed.action.text, '点位：东区配电房\n风险等级：中');
    const text = store.messageText('u1', messageId)!;
    assert.match(text, /本周巡检/);
    assert.match(text, /点位：东区配电房/);
  } finally { cleanup(); }
});

test('伪 HTML 模板：落盘 template.html、支持复用 layout、导出携带且导入不保留 meta.json', () => {
  const { store, cleanup } = makeStore();
  try {
    const main = store.main('u1');
    const tpl = `<row align="between"><title level="2">进度与回执</title><badge tone="info">处理中</badge></row><layout name="steps" /><input key="note" label="补充说明" required="true" />`;
    const card = store.cards.save('u1', undefined, {
      name: '带回执进度卡',
      description: '复用 steps 版式并附带输入框',
      trigger: '需要汇报进度并让用户补充说明时使用',
      layout: 'steps',
      template: tpl,
      fields: [],
      actions: [],
    });
    assert.equal(existsSync(join(store.cards.userCardDir('u1', card.id), 'template.html')), true);
    assert.equal(card.definition.template, tpl);

    // 导出 zip 携带 meta.json + card.json + template.html
    const exported = store.cards.exportZip('u1', card.id);
    const entries = readZip(exported.data);
    assert.ok(entries.has(CARD_ARCHIVE_META_FILE));
    assert.ok(entries.has(CARD_ARCHIVE_DATA_FILE));
    assert.ok(entries.has('template.html'));

    // 导入后恢复 template.html，不保留 meta.json
    const imported = store.cards.importZip('u2', exported.data);
    assert.equal(imported.definition.template, tpl);
    assert.equal(existsSync(join(store.cards.userCardDir('u2', imported.id), 'template.html')), true);
    assert.equal(existsSync(join(store.cards.userCardDir('u2', imported.id), CARD_ARCHIVE_META_FILE)), false);

    // 发布并提交模板内嵌表单
    const prepared = store.cards.prepare('u1', card.id, { steps: [{ name: '核查', status: 'done' }] });
    assert.equal(prepared.ok, true);
    const messageId = store.insertMessage('u1', 'assistant', '', [], { source: main.id });
    store.cards.publish(messageId, prepared as any);
    assert.throws(() => store.cards.claim('u1', messageId, 'submit', {}), /请填写「补充说明」/);
    const claimed = store.cards.claim('u1', messageId, 'submit', { note: '已确认无误' });
    assert.equal(claimed.action.text, '补充说明：已确认无误');
  } finally { cleanup(); }
});
