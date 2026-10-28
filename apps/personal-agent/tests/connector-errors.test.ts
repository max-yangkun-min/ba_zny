import assert from 'node:assert/strict';
import test from 'node:test';
import { connectorConnectionFailure } from '../server/connector-errors.js';

const secret = 'upstream-fixture-secret';
function failure(status: number, body: unknown, contentType = 'application/json') {
  return Object.assign(new Error(secret), { status, response: new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': contentType } }) });
}

test('邮箱授权码错误、服务限制和网络失败提供不同提示，响应可重复读取', async () => {
  const error = failure(422, { detail: '邮箱授权失败或已失效，请确认已开启收发服务，并重新填写客户端授权码' });
  assert.match((await connectorConnectionFailure(error)).message, /账号或授权码验证失败/);
  assert.equal(error.response.bodyUsed, false);
  assert.match((await connectorConnectionFailure(failure(422, { detail: '邮箱未能完成操作，请检查客户端服务是否开启或受到邮箱安全策略限制' }))).message, /安全限制/);
  assert.match((await connectorConnectionFailure(failure(422, { detail: '暂时无法连接邮箱服务，请稍后重试' }))).message, /连接邮箱服务器/);
});

test('后台失败以状态为准，不把 503 误报成邮箱授权失败', async () => {
  for (const status of [500, 502, 503]) {
    const result = await connectorConnectionFailure(failure(status, { detail: '邮箱授权失败或已失效，请确认已开启收发服务，并重新填写客户端授权码' }));
    assert.equal(result.code, 'BAD_GATEWAY'); assert.match(result.message, /后台连接服务异常/);
    assert.doesNotMatch(result.message, /授权码验证失败/);
  }
  for (const status of [408, 504]) assert.match((await connectorConnectionFailure(failure(status, { detail: secret }))).message, /超时/);
  assert.match((await connectorConnectionFailure(new TypeError(secret))).message, /无法连接后台服务/);
});

test('登录、权限、冲突、频率及未确认状态分别提示', async () => {
  for (const [status, code] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [409, 'CONFLICT'], [429, 'TOO_MANY_REQUESTS']] as const)
    assert.equal((await connectorConnectionFailure(failure(status, { detail: secret }))).code, code);
  assert.match((await connectorConnectionFailure(new Error('unconfirmed'))).message, /刷新查看连接结果/);
  assert.match((await connectorConnectionFailure(new DOMException(secret, 'TimeoutError'))).message, /超时/);
});

test('未知、恶意、无效 JSON 及 HTML 上游内容不会回显', async () => {
  for (const error of [
    failure(422, { detail: secret }), failure(422, { detail: `认证失败 ${secret}` }),
    failure(422, { detail: [{ msg: secret }] }), failure(422, { code: secret, message: secret }),
    failure(422, `{${secret}`), failure(422, `<html>${secret}</html>`, 'text/html'),
    new Error(secret), { status: 422, response: secret }, null,
  ]) {
    const result = await connectorConnectionFailure(error);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
    assert.doesNotMatch(result.message, /授权码验证失败/);
  }
});
