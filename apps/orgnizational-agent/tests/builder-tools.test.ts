import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { BlueprintRepo } from '../server/blueprints';
import { createBuilderTools } from '../server/builder-tools';
import { SALES_BLUEPRINT } from '../shared/blueprint';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'oa-builder-tools-'));
  const store = new Store(directory);
  const repo = new BlueprintRepo(store.db);
  repo.init();
  store.upsertMember({ id: 'u1', username: 'u1', display_name: '杜龙', avatar_url: null, is_admin: true }, 'token');
  const draft = repo.createDraft({ name: '新工作台', author: 'u1' });
  const tools = createBuilderTools(draft.id, repo, store);
  const tool = (name: string) => tools.find(item => item.name === name)!;
  const call = async (name: string, input: Record<string, unknown> = {}) =>
    tool(name).handler(input, { sessionId: 's1', signal: new AbortController().signal });
  return { store, repo, draft, call, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const textOf = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text);

test('a blank draft can be filled entirely through builder tools', async () => {
  const s = setup();
  try {
    const empty = textOf(await s.call('workbench_read'));
    assert.equal(empty.blueprint.flow.stages.length, 0);
    assert.equal(empty.members.length, 1);

    await s.call('workbench_update', {
      name: '特色盒子发布流程',
      rules: SALES_BLUEPRINT.capability.rules,
      skills: SALES_BLUEPRINT.capability.skills,
      connectors: SALES_BLUEPRINT.capability.connectors,
      assignees: [{ memberId: 'u1', role: '流程负责人' }],
    });
    for (const chain of SALES_BLUEPRINT.flow.chains) await s.call('workbench_add_chain', { chain });
    for (const stage of SALES_BLUEPRINT.flow.stages) await s.call('workbench_add_stage', { stage });
    for (const itemType of SALES_BLUEPRINT.capability.itemTypes) await s.call('workbench_add_item_type', { itemType });

    const validation = textOf(await s.call('workbench_validate'));
    assert.deepEqual(validation.problems, []);

    const before = s.repo.get(s.draft.id)!;
    assert.equal(before.flow.stages.length, 5);
    assert.equal(before.name, '特色盒子发布流程');
    assert.equal(before.assignees?.length, 1);

    const published = textOf(await s.call('workbench_publish'));
    assert.equal(published.summary.version, 1);
    assert.equal(s.repo.get(s.draft.id)!.status, 'published');
  } finally { s.close(); }
});

test('validation and publish refuse an incomplete flow', async () => {
  const s = setup();
  try {
    await s.call('workbench_add_stage', { stage: { id: 'only', name: '唯一阶段', order: 1, board: 'pipeline', agent: { actions: ['do'], doneWhen: 'done' } } });
    const validation = textOf(await s.call('workbench_validate'));
    assert.ok(validation.problems.length > 0);
    const publish = await s.call('workbench_publish');
    assert.equal(publish.isError, true);
    assert.equal(s.repo.get(s.draft.id)!.version, 0);
  } finally { s.close(); }
});

test('dedicated tools update title, members, skills and rules together', async () => {
  const s = setup();
  try {
    await s.call('workbench_set_title', { title: 'Blade 盒子发布' });
    await s.call('workbench_set_members', { members: [{ username: 'u1', role: '负责人' }] });
    await s.call('workbench_set_skills', { skills: [SALES_BLUEPRINT.capability.skills[0]!] });
    await s.call('workbench_set_rules', { rules: [SALES_BLUEPRINT.capability.rules[0]!] });
    const stageId = 'step-skill-stage';
    await s.call('workbench_add_stage', { stage: { id: stageId, name: '绑定技能阶段', order: 1, board: 'pipeline', agent: { actions: ['处理'], doneWhen: '完成' } } });
    await s.call('workbench_set_step_skills', { stageId, skills: [SALES_BLUEPRINT.capability.skills[1]!] });

    const blueprint = s.repo.get(s.draft.id)!;
    assert.equal(blueprint.title, 'Blade 盒子发布');
    assert.equal(blueprint.name, 'Blade 盒子发布');
    assert.equal(blueprint.assignees?.length, 1);
    assert.equal(blueprint.capability.skills.length, 2);
    assert.equal(blueprint.capability.rules.length, 1);
    assert.equal(blueprint.flow.stages.find(stage => stage.id === stageId)?.skills?.length, 1);
    assert.equal(s.repo.members(s.draft.id).length, 1);
  } finally { s.close(); }
});
