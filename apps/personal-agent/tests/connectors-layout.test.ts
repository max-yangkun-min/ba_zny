import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { connectorCatalog, type Connector } from '../server/connectors.js';
import { ConnectorIcon } from '../web/ConnectorDetailLayout.js';

const connector = (name: string): Connector => ({
  name, display_name: '飞书', description: '连接应用', available: true, source: 'builtin', operations: 9,
  connection: { status: 'connected', account_label: '当前账号', verified_at: '2026-10-27T00:00:00Z' },
});
for (const format of ['png', 'jpeg', 'gif', 'webp']) {
  test(`包内 ${format} 图标经过 PA 投影后用于列表和详情，并优先于品牌表`, () => {
    const icon = `data:image/${format};base64,iVBORw0KGgo=`;
    for (const name of ['connector.builtin.github', 'connector.builtin.feishu']) {
      const item = connectorCatalog.parse({ connectors: [{ ...connector(name), icon, config: { secret: 'private' } }] }).connectors[0];
      assert.equal(item.icon, icon);
      assert.equal('config' in item, false);
      for (const large of [false, true]) {
        const html = renderToStaticMarkup(createElement(ConnectorIcon, { connector: item, large }));
        assert.ok(html.includes(`<img src="${icon}"`));
        assert.ok(!html.includes('/connector-logos/'));
      }
    }
  });
}

test('无包图标或非法图片地址仍回退品牌表，再回退首字母', () => {
  for (const icon of [undefined, null, '', 'https://example.com/icon.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,', 'data:image/png;base64,not base64!', 'data:image/png;base64,abc']) {
    const branded = connectorCatalog.parse({ connectors: [{ ...connector('connector.builtin.feishu'), icon }] }).connectors[0];
    assert.ok(renderToStaticMarkup(createElement(ConnectorIcon, { connector: branded })).includes('src="/connector-logos/feishu.svg"'));
    const github = { ...branded, name: 'connector.builtin.github', display_name: 'GitHub' };
    const html = renderToStaticMarkup(createElement(ConnectorIcon, { connector: github }));
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('>G</span>'));
  }
});
