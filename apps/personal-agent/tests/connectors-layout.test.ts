import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Connector } from '../server/connectors.js';
import { ConnectorDetailLayout } from '../web/ConnectorDetailLayout.js';

const connector = (name: string): Connector => ({
  name, display_name: '飞书', description: '连接应用', available: true, source: 'builtin', operations: 9,
  connection: { status: 'connected', account_label: '当前账号', verified_at: '2026-10-27T00:00:00Z' },
});
const surface = createElement('section', { 'aria-label': '飞书授权' }, createElement('h3', null, '飞书'), createElement('button', null, '添加能力'), createElement('button', null, '管理连接'));

test('托管飞书详情直接展示共享授权入口，不叠加居中大标题和四行信息卡', () => {
  const html = renderToStaticMarkup(createElement(ConnectorDetailLayout, { connector: connector('connector.builtin.feishu') }, surface));
  assert.match(html, /<section aria-label="飞书授权">/);
  assert.match(html, /<div class="connector-detail-heading"><span class="connector-icon connector-brand-icon large"[^>]*><img src="\/connector-logos\/feishu\.svg"/);
  assert.match(html, /添加能力/);
  assert.match(html, /管理连接/);
  assert.equal((html.match(/<h[23]/g) ?? []).length, 1);
  for (const duplicate of ['<h2', 'connector-icon large', 'settings-surface', '连接信息', '提供的操作', '最近验证']) assert.equal(html.includes(duplicate), false, duplicate);
});

test('普通内置和个人连接器仍保留原账号、来源、操作数与验证信息', () => {
  for (const name of ['connector.builtin.erpnext', 'connector.personal.feishu']) {
    const item = { ...connector(name), source: name.includes('.personal.') ? 'personal' : 'builtin' };
    const html = renderToStaticMarkup(createElement(ConnectorDetailLayout, { connector: item }, surface));
    for (const original of ['connector-detail-heading', 'connector-icon large', '连接信息', '当前账号', '提供的操作', '9 项', '最近验证', '添加能力']) assert.equal(html.includes(original), true, `${name}: ${original}`);
  }
});
