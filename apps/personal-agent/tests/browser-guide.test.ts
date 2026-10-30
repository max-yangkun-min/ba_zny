import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserExtensionPane } from '../web/BrowserExtensionPane.js';
import { extensionReadyState } from '@blade-hq/ui/lib/extension-readiness';

test('插件引导按真实连接展示，离线提供安装与登录步骤，连接后隐藏安装提示', () => {
  const render = (online: boolean) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(['browser-extension-status'], { online });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BrowserExtensionPane)));
    client.clear(); return html;
  };
  const missing = render(false);
  assert.match(missing, /data-status="waiting"/); assert.match(missing, /加载已解压的扩展程序/); assert.match(missing, /与客户端相同的账号/);
  assert.match(missing, /\/api\/desktop\/browser-extension.zip/); assert.doesNotMatch(missing, /我已安装|已确认安装/);
  const connected = render(true);
  assert.match(connected, /data-status="connected"/); assert.doesNotMatch(connected, /class="extension-flow"/);
  assert.match(connected, /<details class="extension-more"><summary>查看安装步骤与连接帮助/);
});

test('复用 Blade 的插件就绪判断，只有浏览器确认相同构建才算更新生效', () => {
  assert.equal(extensionReadyState({ online: false }), 'idle');
  assert.equal(extensionReadyState({ online: false, preparedBuildId: 'new' }), 'prepared');
  assert.equal(extensionReadyState({ online: true, preparedBuildId: 'new', connectedBuildId: 'old' }), 'connected');
  assert.equal(extensionReadyState({ online: true, preparedBuildId: 'new' }), 'connected');
  assert.equal(extensionReadyState({ online: true, preparedBuildId: 'new', connectedBuildId: 'new' }), 'updated');
});
