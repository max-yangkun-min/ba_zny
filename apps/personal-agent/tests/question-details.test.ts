import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import BuiltinToolDetails from '../web/BuiltinToolDetails.js';

const question = { question: '看板用于什么？', options: [{ label: '个人任务', description: '按待办、进行中、完成流转' }] };

test('活动提问详情展示问题与选项，不递归展示参数字段或提供第二个回答入口', () => {
  const html = renderToStaticMarkup(createElement(BuiltinToolDetails, {
    id: 'question-tool', detail: { name: 'builtin:AskUserQuestion', arguments: JSON.stringify({ questions: [question, { ...question, multiSelect: true }] }), result: null },
  }));
  const visible = html.split('<details')[0];
  for (const text of ['看板用于什么？', '个人任务', '按待办、进行中、完成流转', '单选', '可多选', '聊天中的提问卡片']) assert.ok(visible.includes(text));
  assert.ok(!visible.includes('tool-fields'));
  assert.ok(!visible.includes('<input'));
  assert.ok(html.includes('查看原始调用'));
});

test('无法解析的问题保留通用详情和错误信息', () => {
  const html = renderToStaticMarkup(createElement(BuiltinToolDetails, {
    id: 'invalid-question', detail: { name: 'AskUserQuestion', arguments: '{}', result: { error: '问题不完整' } },
  }));
  assert.ok(html.includes('调用内容'));
  assert.ok(html.includes('执行未完成'));
  assert.ok(html.includes('问题不完整'));
});
