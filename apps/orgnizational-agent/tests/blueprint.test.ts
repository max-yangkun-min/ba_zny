import test from 'node:test';
import assert from 'node:assert/strict';
import { SALES_BLUEPRINT, batonLabel, deriveBaton, validateBlueprint, type Blueprint, type WorkItem } from '../shared/blueprint';
import { INITIAL_ITEMS } from '../web/mock';
import { WORKBENCH_CATALOG } from '../shared/workbenches';

const byId = (id: string) => INITIAL_ITEMS.find(item => item.id === id)!;

test('the sales blueprint passes publish-time validation', () => {
  assert.deepEqual(validateBlueprint(SALES_BLUEPRINT), []);
});

test('the baton is derived from pending work, rules, then the decision chain', () => {
  assert.deepEqual(deriveBaton(byId('bc'), SALES_BLUEPRINT), { side: 'us', kind: 'agent', text: '正在查工商信息和历史沟通' });
  assert.equal(deriveBaton(byId('qm'), SALES_BLUEPRINT).kind, 'human');
  assert.equal(batonLabel(deriveBaton(byId('qm'), SALES_BLUEPRINT)), '轮到你');
  assert.equal(batonLabel(deriveBaton(byId('yy'), SALES_BLUEPRINT)), '等对方');

  const waiting = deriveBaton(byId('zt'), SALES_BLUEPRINT);
  assert.equal(waiting.side, 'them');
  assert.equal(waiting.kind, 'chain');
  assert.equal(batonLabel(waiting), '轮到对方');
});

test('a confirmed quote moves to negotiating and then waits on the counterparty', () => {
  const quoted = byId('hx');
  const before = deriveBaton(quoted, SALES_BLUEPRINT);
  assert.equal(before.kind, 'human');

  const confirmed: WorkItem = { ...quoted, stageId: 'negotiating', pending: undefined };
  const after = deriveBaton(confirmed, SALES_BLUEPRINT);
  assert.equal(after.side, 'them');
  assert.equal(after.kind, 'chain');
});

test('validation catches broken references instead of publishing them', () => {
  const broken: Blueprint = structuredClone(SALES_BLUEPRINT);
  broken.flow.stages[0]!.exitTo = 'missing-stage';
  broken.flow.stages[0]!.human = { gate: 'missing-rule' };
  broken.capability.pages = broken.capability.pages.filter(page => page.id !== 'lead');
  const problems = validateBlueprint(broken);
  assert.ok(problems.some(problem => problem.includes('missing-stage')));
  assert.ok(problems.some(problem => problem.includes('missing-rule')));
  assert.ok(problems.some(problem => problem.includes('lead')));
});

test('decision-chain nodes are a broad concept: person, role or step', () => {
  const nodes = SALES_BLUEPRINT.flow.chains[0]!.nodes;
  assert.deepEqual(nodes.map(node => node.kind), ['person', 'role', 'person', 'step']);
  assert.equal(nodes[3]!.influence, 'blocker');
});

test('every catalog workbench is valid at publish time', () => {
  for (const seed of WORKBENCH_CATALOG) {
    assert.deepEqual(validateBlueprint(seed.blueprint), [], seed.blueprint.name);
  }
});

test('a flow with only external gates is valid', () => {
  const externalOnly = structuredClone(SALES_BLUEPRINT);
  for (const stage of externalOnly.flow.stages) delete stage.human;
  assert.deepEqual(validateBlueprint(externalOnly), []);
});
