import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { artifactKind } from '../web/artifact-preview';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Artifacts from '../web/Artifacts';
import { Markdown } from '../web/Markdown';

test('Markdown previews recognize MIME and file extensions', () => {
  for (const [name, mime] of [['report.md', 'application/octet-stream'], ['REPORT.MARKDOWN', 'text/plain'], ['report', 'text/markdown']]) {
    assert.equal(artifactKind({ id: 'file', name, mime, size: 12 }), 'markdown');
  }
  assert.equal(artifactKind({ id: 'file', name: 'report.pdf', mime: 'application/pdf', size: 12 }), 'file');
});

test('document and thumbnail renderer keeps GFM and escapes embedded HTML', () => {
  const html = renderToStaticMarkup(createElement(Markdown, null, '# Report\n\n| Item | Value |\n| --- | --- |\n| Total | 3 |\n\n<script>alert(1)</script>\n\n[Open](https://example.com)'));
  assert.match(html, /<h1>Report<\/h1>/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /rel="noopener noreferrer"/);
});

test('生成内容每个文件只渲染一张卡片', () => {
  const client = new QueryClient();
  const files = ['first', 'second'].map(id => ({ id, name: `${id}.md`, mime: 'text/markdown', size: 1, createdAt: '2026-10-27T00:00:00.000Z', sequence: 1 }));
  client.setQueryData(['artifacts', 'all'], { pages: [{ items: files, nextCursor: null }], pageParams: [undefined] });
  try {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Artifacts, { onOpen: () => {} })));
    assert.equal((html.match(/class="artifact-card"/g) ?? []).length, files.length);
  } finally { client.clear(); }
});
