import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const cases = JSON.parse(readFileSync(new URL('../benchmarks/mod.json', import.meta.url))).cases;
const evidence = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.ok(evidence.commit && /deepseek.*4[.-]1.*flash/i.test(evidence.actualModelId), '固定实际 Flash 模型与实现版本');
for (const scenario of cases) {
  const sample = evidence.samples.find(sample => sample.id === scenario.id);
  assert.ok(sample && typeof sample.firstDeliveryPass === 'boolean', `${scenario.id}: 记录首次交付结果`);
  assert.equal(sample.finalPass, true, `${scenario.id}: 最终业务路径尚未通过`);
  assert.equal(sample.intentChecks.length, scenario.checks.length);
  assert.ok(sample.intentChecks.every(check => check.passed && check.evidence), `${scenario.id}: 每项操作都需要实际证据`);
  assert.ok(sample.browserEvidence?.length && sample.dataEvidence, `${scenario.id}: 浏览器和持久数据证据`);
  for (const key of ['durationMs','toolCalls','repairRounds','userCorrections']) assert.ok(Number.isFinite(sample[key]), `${scenario.id}: ${key}`);
}
console.log(`Mod benchmark：${cases.length} 场景完成，首次成功 ${evidence.samples.filter(sample => sample.firstDeliveryPass).length}/${cases.length}`);
