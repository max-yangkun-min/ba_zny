import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { BlueprintRepo } from '../server/blueprints';
import { SALES_BLUEPRINT } from '../shared/blueprint';
import { WORKBENCH_CATALOG } from '../shared/workbenches';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'oa-blueprints-'));
  const store = new Store(directory);
  const repo = new BlueprintRepo(store.db);
  repo.init();
  return { directory, store, repo, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('the first start seeds the sales blueprint', () => {
  const s = setup();
  try {
    const list = s.repo.list();
    assert.equal(list.length, WORKBENCH_CATALOG.length);
    const sales = list.find(item => item.name === '华东销售')!;
    assert.equal(sales.version, 1);
  } finally { s.close(); }
});

test('publishing advances the version and persists the definition', () => {
  const s = setup();
  try {
    const id = s.repo.list().find(item => item.name === '华东销售')!.id;
    const published = s.repo.publish(id);
    assert.equal(published.version, 2);
    assert.equal(s.repo.get(id)!.version, 2);
  } finally { s.close(); }
});

test('a new workbench gets its own row and version', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '华南销售', definition: SALES_BLUEPRINT, actor: 'u1' });
    assert.equal(created.version, 1);
    assert.equal(s.repo.list().length, WORKBENCH_CATALOG.length + 1);
  } finally { s.close(); }
});

test('an invalid definition is rejected instead of published', () => {
  const s = setup();
  try {
    const id = s.repo.list().find(item => item.name === '华东销售')!.id;
    const broken = structuredClone(SALES_BLUEPRINT);
    broken.flow.stages[0]!.exitTo = 'missing-stage';
    assert.throws(() => s.repo.publish(id, broken), /校验未通过/);
    assert.equal(s.repo.list().find(item => item.name === '华东销售')!.version, 1);
  } finally { s.close(); }
});

test('publishing records who can use the workbench, and mine reads it', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '共享流程', definition: SALES_BLUEPRINT, actor: 'u1' });
    const blueprint = s.repo.get(created.id)!;
    blueprint.assignees = [{ memberId: 'u2', role: '成员' }];
    s.repo.publish(created.id, blueprint, 'u1');

    assert.equal(s.repo.isMember(created.id, 'u2'), true);
    assert.equal(s.repo.isMember(created.id, 'u3'), false);
    assert.equal(s.repo.mine('u2').length, 1);
    assert.equal(s.repo.mine('u2')[0]?.role, '成员');
    assert.equal(s.repo.mine('u3').length, 0);
  } finally { s.close(); }
});

test('adding and removing a workbench member does not bump the version', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '共享流程', definition: SALES_BLUEPRINT, actor: 'u1' });
    const before = s.repo.get(created.id)!.version;
    s.repo.addMember(created.id, 'u2', '成员', 'u1');
    assert.equal(s.repo.isMember(created.id, 'u2'), true);
    assert.equal(s.repo.get(created.id)!.version, before);
    assert.equal(s.repo.mine('u2').length, 1);
    s.repo.removeMember(created.id, 'u2');
    assert.equal(s.repo.isMember(created.id, 'u2'), false);
    assert.equal(s.repo.mine('u2').length, 0);
  } finally { s.close(); }
});

test('the creator is assigned by default and cannot be removed', () => {
  const s = setup();
  try {
    s.store.upsertMember({ id: 'u1', username: 'u1', display_name: '创建人', avatar_url: null, is_admin: true }, 'token');
    const draft = s.repo.createDraft({ name: '我的工作台', author: 'u1' });
    assert.equal(draft.members, 1);
    const rows = s.repo.members(draft.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.member_id, 'u1');
    assert.equal(rows[0]?.role, '负责人');
    assert.throws(() => s.repo.removeMember(draft.id, 'u1'), /创建人不能移出/);
  } finally { s.close(); }
});

test('admin can update skills, rules, connectors and knowledge per workbench', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '配置验证', definition: SALES_BLUEPRINT, actor: 'u1' });
    const updated = s.repo.updateCapability(created.id, {
      skills: [{ id: 's1', name: '测试技能', source: 'generated' }],
      connectors: [{ id: 'c1', name: '测试系统', status: 'connected', how: '接口' }],
      knowledge: [{ id: 'kb1', name: '产品手册', documents: 12 }],
    });
    const blueprint = s.repo.get(created.id)!;
    assert.equal(updated.id, created.id);
    assert.equal(blueprint.capability.skills[0]?.name, '测试技能');
    assert.equal(blueprint.capability.connectors[0]?.name, '测试系统');
    assert.equal(blueprint.capability.knowledge?.[0]?.name, '产品手册');
  } finally { s.close(); }
});

test('a skill can be bound to a step and is cleared when removed from the workbench', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '步骤技能', definition: SALES_BLUEPRINT, actor: 'u1' });
    const stageId = SALES_BLUEPRINT.flow.stages[0]!.id;
    const skill = { id: 'step-skill', name: '步骤技能', source: 'generated' as const };
    s.repo.setStepSkills(created.id, stageId, [skill]);
    const bound = s.repo.get(created.id)!;
    assert.equal(bound.capability.skills.some(item => item.id === skill.id), true);
    assert.deepEqual(bound.flow.stages.find(stage => stage.id === stageId)?.skills, [skill.id]);

    s.repo.setSkillLevel(created.id, skill.id, 'workbench');
    assert.equal(s.repo.get(created.id)!.flow.stages.find(stage => stage.id === stageId)?.skills?.length, 0);
    assert.equal(s.repo.get(created.id)!.capability.skills.some(item => item.id === skill.id), true);

    s.repo.updateCapability(created.id, { skills: [] });
    const cleared = s.repo.get(created.id)!;
    assert.equal(cleared.flow.stages.find(stage => stage.id === stageId)?.skills?.length, 0);
  } finally { s.close(); }
});

test('deleting a workbench removes it and its memberships', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '待删除', definition: SALES_BLUEPRINT, actor: 'u1' });
    s.repo.addMember(created.id, 'u2', '成员', 'u1');
    assert.equal(s.repo.remove(created.id), true);
    assert.equal(s.repo.get(created.id), undefined);
    assert.equal(s.repo.isMember(created.id, 'u2'), false);
    assert.equal(s.repo.mine('u2').length, 0);
    assert.equal(s.repo.remove(created.id), false);
  } finally { s.close(); }
});

test('a deleted catalog workbench does not come back after a restart', () => {
  const s = setup();
  try {
    const sales = s.repo.list().find(item => item.name === '华东销售')!;
    assert.equal(s.repo.remove(sales.id), true);
    s.repo.init();
    assert.equal(s.repo.list().some(item => item.name === '华东销售'), false);
  } finally { s.close(); }
});

test('a private workbench is visible only to its creator', () => {
  const s = setup();
  try {
    const created = s.repo.createDraft({ name: '我的私有工作台', author: 'u1' });
    assert.equal(created.visibility, 'private');
    assert.equal(s.repo.owned('u1').length, 1);
    assert.equal(s.repo.owned('u2').length, 0);
    assert.equal(s.repo.mine('u1').some(item => item.id === created.id), true);
    assert.equal(s.repo.mine('u2').some(item => item.id === created.id), false);
    assert.equal(s.repo.listFor('u1').some(item => item.id === created.id), true);
    assert.equal(s.repo.listFor('u2').some(item => item.id === created.id), false);
  } finally { s.close(); }
});

test('editing a published workbench marks unpublished changes until republish', () => {
  const s = setup();
  try {
    const created = s.repo.create({ name: '发布后修改', definition: SALES_BLUEPRINT, actor: 'u1' });
    assert.equal(s.repo.get(created.id)?.draftChanges, false);
    s.repo.updateCapability(created.id, { skills: [{ id: 'changed', name: '改动技能', source: 'generated' }] });
    const dirty = s.repo.list().find(item => item.id === created.id)!;
    assert.equal(dirty.draftChanges, true);
    assert.equal(s.repo.get(created.id)?.draftChanges, true);
    s.repo.publish(created.id);
    const clean = s.repo.list().find(item => item.id === created.id)!;
    assert.equal(clean.draftChanges, false);
  } finally { s.close(); }
});

test('the first admin claims seeded workbenches for the deploying organization', () => {
  const s = setup();
  try {
    s.store.upsertMember({ id: 'admin-local', username: 'admin', display_name: '本地管理员', avatar_url: null, is_admin: true }, 'token');
    assert.equal(s.repo.claimSeeded('admin-local'), WORKBENCH_CATALOG.length);
    assert.equal(s.repo.claimSeeded('admin-local'), 0);
    for (const item of s.repo.list()) {
      assert.equal(s.repo.get(item.id)?.source.authorId, 'admin-local');
    }
  } finally { s.close(); }
});
