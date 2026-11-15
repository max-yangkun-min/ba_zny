import type { ContextAttachment } from '@blade-hq/agent-client';

interface ContextRule { text: string; source?: string | null; default?: boolean }
const HEADER = '用户当次要求优先；当前规则由所有“当前有效规则”资料共同组成，各资料只替换自身此前版本。';
const FOOTER = '某连接器没有任何规则时只收不动：不处理、不回复，只在汇总里体现。';
export const RULE_CONTEXT_BUDGET = 64_000;
// Defaults are read from the connector package at execution time. Keep room for
// them independently of saved rules; headers/footers use the actual renderer.
export const DEFAULT_RULE_RESERVE = 4096;
const CHUNK_BYTES = 32_000;
const entry = (rule: ContextRule) => `- [${rule.source ?? '用户'}${rule.default ? '；默认' : ''}] ${rule.text}`;
const body = (entries: string[]) => `${HEADER}\n${entries.join('\n') || '当前没有规则。'}\n${FOOTER}`;
export function renderRuleContext(rules: ContextRule[]): ContextAttachment[] {
  const chunks: string[][] = [[]];
  for (const rule of rules) {
    const line = entry(rule);
    const current = chunks[chunks.length - 1];
    if (current.length && Buffer.byteLength(body([...current, line]), 'utf8') > CHUNK_BYTES) chunks.push([line]);
    else current.push(line);
  }
  return chunks.map((lines, index) => ({
    id: index ? `pa:connector-rules:${index + 1}` : 'pa:connector-rules',
    label: '当前有效规则', action: 'restore', update_format: 'diff', content: body(lines), data: { ruleChunk: true },
  }));
}
export function checkRulesSize(rules: ContextRule[]) {
  const chunks = renderRuleContext(rules);
  if (chunks.some(chunk => Array.from(chunk.content).length > RULE_CONTEXT_BUDGET)
    || chunks.reduce((bytes, chunk) => bytes + Buffer.byteLength(chunk.content, 'utf8'), DEFAULT_RULE_RESERVE) > RULE_CONTEXT_BUDGET) {
    throw new Error('规则总内容过长，请先合并或删除已有规则。');
  }
}
