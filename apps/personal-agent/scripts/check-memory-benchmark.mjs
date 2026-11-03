import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const cases = JSON.parse(readFileSync(new URL('../benchmarks/memory.json', import.meta.url)));
const evidence = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.ok(evidence.commit && evidence.model, '记录实现 commit 与实际模型');
for (const scenario of cases) {
  const sample = evidence.samples.find(sample => sample.id === scenario.id);
  assert.ok(sample?.requestId && sample.executionId && sample.nextContext, `${scenario.id}: 缺少消费和下一轮 Context 证据`);
  assert.ok(Number.isFinite(sample.durationMs) && sample.usage, `${scenario.id}: 缺少耗时和用量`);
  for (const text of scenario.contains) assert.ok(sample.after.includes(text) && sample.nextContext.includes(text), `${scenario.id}: 未保留 ${text}`);
  for (const text of scenario.excludes) assert.ok(!sample.after.includes(text), `${scenario.id}: 误存 ${text}`);
}
console.log(`记忆 benchmark：${cases.length} 个真实输入场景通过，模型 ${evidence.model}，提交 ${evidence.commit}`);
