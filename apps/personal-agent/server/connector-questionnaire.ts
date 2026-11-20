import { renderRuleContext } from './rule-context.js';
import type { BladeClient } from '@blade-hq/agent-client';
import type { Store } from './store.js';
export const FEISHU = 'connector.builtin.feishu';
export type Questionnaire = NonNullable<Awaited<ReturnType<BladeClient['connectors']['guide']>>['questionnaire']>;
const questionnaires = new WeakMap<BladeClient, Questionnaire>();
export const topicOf = (text: string) => text.split(/[:：]/, 1)[0].trim();
export function effectiveRules(store: Store, owner: string, definition?: Questionnaire) {
  const rules = store.rules(owner);
  return [...rules, ...(definition?.questions ?? []).filter(q => q.topic && !rules.some(r => r.source === FEISHU && topicOf(r.text) === q.topic))
    .map(q => ({ id: `default:${q.id}`, source: FEISHU, text: `${q.topic}：${q.options.find(o => o.value === q.default)!.rule}`, default: true }))];
}
export async function readQuestionnaire(client: BladeClient, signal?: AbortSignal) {
  const guide = await client.connectors.guide(FEISHU, { signal: signal ?? AbortSignal.timeout(3000) });
  if (!guide.questionnaire?.questions?.length) throw new Error('飞书连接设置暂不可用');
  questionnaires.set(client, guide.questionnaire);
  return guide.questionnaire;
}
export async function rulesContext(store: Store, owner: string, client: BladeClient, previous: Record<string, Record<string, unknown>> = {}) {
  let definition = questionnaires.get(client);
  if (!definition) {
    try { definition = await readQuestionnaire(client); } catch { definition = questionnaires.get(client); }
  }
  const attachments = renderRuleContext(effectiveRules(store, owner, definition));
  const current = new Set(attachments.map(item => item.id));
  // Missing contributions do not remove old Context. Use the standard previous
  // cursor to retire surplus chunks after deletion, without touching other IDs.
  for (const key of Object.keys(previous)) if (/^pa:connector-rules(?::[0-9]+)?$/.test(key) && !current.has(key)) {
    attachments.push({ id: key, label: '当前有效规则', content: '', action: 'remove' });
  }
  return attachments;
}
