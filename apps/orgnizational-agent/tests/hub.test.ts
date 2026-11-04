import test from 'node:test';
import assert from 'node:assert/strict';
import { hubBaseUrl, hubKnowledgeUrl, hubSkillUrl } from '../server/hub';

test('Hub URLs follow agent -> hub and 8020 -> 8010', () => {
  assert.equal(hubBaseUrl('https://agent.preview.bladeai.com.cn'), 'https://hub.preview.bladeai.com.cn');
  assert.equal(hubBaseUrl('http://127.0.0.1:8020'), 'http://127.0.0.1:8010');
  assert.equal(hubSkillUrl('https://agent.preview.bladeai.com.cn', 'pool-default/hang-mu-bian-dui-fan-qian-jing-jie-sou-suo'), 'https://hub.preview.bladeai.com.cn/skills/pool-default/hang-mu-bian-dui-fan-qian-jing-jie-sou-suo');
  assert.equal(hubKnowledgeUrl('https://agent.preview.bladeai.com.cn', '1'), 'https://hub.preview.bladeai.com.cn/kb/1/docs/');
});
