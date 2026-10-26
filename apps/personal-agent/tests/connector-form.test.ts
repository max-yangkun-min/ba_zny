import assert from 'node:assert/strict';
import test from 'node:test';
import { connectorForm } from '../web/connector-form.js';

// Shape generated on 218: shared fields with either of two credential pairs.
const schema = {
  type: 'object',
  properties: {
    base_url: { type: 'string', title: '系统地址' },
    api_key: { type: 'string', title: 'API Key', writeOnly: true },
    api_secret: { type: 'string', title: 'API Secret', writeOnly: true },
    username: { type: 'string', title: '账号（可选）' },
    password: { type: 'string', title: '密码（可选）', writeOnly: true },
    otp: { type: 'string', writeOnly: true },
  },
  required: ['base_url'],
  anyOf: [{ required: ['api_key', 'api_secret'] }, { required: ['username', 'password'] }],
};

test('ERPNext credential alternatives render all shared fields without requiring both pairs', () => {
  const form = connectorForm(schema);
  assert.equal(form.unsupported, false);
  assert.deepEqual(form.alternatives, [['api_key', 'api_secret'], ['username', 'password']]);
  assert.deepEqual(form.required, ['base_url']);
  assert.deepEqual(form.fields.map(([key]) => key), Object.keys(schema.properties));
  assert.equal(form.fields.find(([key]) => key === 'password')?.[1].writeOnly, true);
});

test('ordinary connection forms keep required and secret field annotations', () => {
  const { anyOf: _, ...ordinary } = schema;
  const form = connectorForm(ordinary);
  assert.equal(form.unsupported, false);
  assert.equal(form.alternatives, null);
  assert.deepEqual(form.fields, connectorForm(schema).fields);
  assert.deepEqual(form.required, ['base_url']);
});

test('alternative constraints that cannot be represented are not silently discarded', () => {
  for (const anyOf of [
    [], null, [{ required: ['missing'] }], [{ required: [] }], [{ required: 'password' }],
    [{ required: ['password'], properties: { password: { minLength: 10 } } }],
    [{ $ref: '#/$defs/login' }], [{ required: ['password'], additionalProperties: false }],
  ]) assert.equal(connectorForm({ ...schema, anyOf }).unsupported, true, JSON.stringify(anyOf));
  for (const keyword of ['oneOf', 'allOf', '$ref', 'if'])
    assert.equal(connectorForm({ ...schema, [keyword]: [] }).unsupported, true, keyword);
  assert.equal(connectorForm({ ...schema, properties: { password: { anyOf: [{ type: 'string' }, { type: 'null' }] } } }).unsupported, true);
});
