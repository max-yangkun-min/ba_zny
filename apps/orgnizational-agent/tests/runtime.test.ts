import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { BlueprintRepo } from '../server/blueprints';
import { RuntimeService } from '../server/runtime';
import type { Blueprint } from '../shared/blueprint';

test('runtime advance only moves agent stages and refuses pending confirmations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-runtime-'));
  try {
    const store = new Store(directory);
    const repo = new BlueprintRepo(store.db);
    repo.init();
    const draft = repo.createDraft({ name: '运行推进测试', author: 'u1' });
    const blueprint = repo.get(draft.id)!;
    blueprint.flow.stages = [
      { id: 'a', name: '助手处理', order: 1, board: 'pipeline', agent: { actions: ['处理'], doneWhen: '完成' }, exitTo: 'b' },
      { id: 'b', name: '本人确认', order: 2, board: 'pipeline', agent: { actions: ['准备'], doneWhen: '完成' }, human: { gate: 'gate-b' }, exitTo: 'c' },
      { id: 'c', name: '助手交付', order: 3, board: 'pipeline', agent: { actions: ['交付'], doneWhen: '完成' } },
    ];
    blueprint.flow.triggerStageId = 'a';
    repo.saveDraft(draft.id, blueprint);
    const runtime = new RuntimeService(store, repo);
    const item = runtime.createFromStart(draft.id, 'webhook', {});
    const moved = runtime.advance(draft.id, item.id, 'ai');
    assert.equal(moved.stageId, 'b');
    assert.throws(() => runtime.advance(draft.id, item.id, 'ai'), /本人确认|不能由接口推进/);
    assert.throws(() => runtime.complete(draft.id, item.id, 'ai'), /本人确认/);
    runtime.approve(draft.id, item.id, 'u1');
    const completed = runtime.complete(draft.id, item.id, 'ai');
    assert.equal(completed.status, 'completed');
    assert.throws(() => runtime.advance(draft.id, item.id, 'ai'), /已完成/);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('external confirmation advances the item before notifying the BA session', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-runtime-external-'));
  try {
    const store = new Store(directory);
    const repo = new BlueprintRepo(store.db);
    repo.init();
    const draft = repo.createDraft({ name: '外部推进测试', author: 'u1' });
    const blueprint = repo.get(draft.id)!;
    blueprint.flow.stages = [
      { id: 'a', name: '助手处理', order: 1, board: 'pipeline', agent: { actions: ['处理'], doneWhen: '完成' }, exitTo: 'b' },
      { id: 'b', name: '外部确认', order: 2, board: 'pipeline', agent: { actions: ['等待'], doneWhen: '完成' }, counterparty: { chainId: 'chain-x', nodeId: 'node-x', need: 'approved' }, exitTo: 'c' },
      { id: 'c', name: '继续交付', order: 3, board: 'pipeline', agent: { actions: ['交付'], doneWhen: '完成' } },
    ];
    blueprint.flow.chains = [{ id: 'chain-x', name: '外部链', nodes: [{ id: 'node-x', kind: 'role', actor: '外部组', role: '确认人', influence: 'decision' }] }];
    blueprint.flow.triggerStageId = 'a';
    repo.saveDraft(draft.id, blueprint);
    const runtime = new RuntimeService(store, repo);
    const item = runtime.createFromStart(draft.id, 'webhook', {});
    runtime.advance(draft.id, item.id, 'ai');
    const moved = runtime.confirmExternal(draft.id, item.id, 'cf-b-external', '外部确认');
    assert.equal(moved.stageId, 'c');
    assert.equal(moved.events.some(event => event.type === 'external_confirmed'), true);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('runtime items get issue keys and editable issue fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-runtime-fields-'));
  try {
    const store = new Store(directory);
    const repo = new BlueprintRepo(store.db);
    repo.init();
    const draft = repo.createDraft({ name: '字段测试', author: 'u1' });
    const blueprint = repo.get(draft.id)!;
    blueprint.flow.stages = [{ id: 's1', name: '处理中', order: 1, board: 'pipeline', agent: { actions: ['处理'], doneWhen: '完成' } }];
    blueprint.flow.triggerStageId = 's1';
    repo.saveDraft(draft.id, blueprint);
    const runtime = new RuntimeService(store, repo);
    const first = runtime.createManual(draft.id, 'u1', '第一条', '内容');
    const second = runtime.createManual(draft.id, 'u1', '第二条', '内容');
    assert.match(first.issueKey, /^OA-\d+$/);
    assert.notEqual(first.issueKey, second.issueKey);
    const updated = runtime.updateItem(draft.id, first.id, 'u1', { priority: 'high', labels: ['财务', '加急'], dueAt: '2026-12-01' });
    assert.equal(updated.priority, 'high');
    assert.deepEqual(updated.labels, ['财务', '加急']);
    assert.equal(updated.dueAt, '2026-12-01');
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
