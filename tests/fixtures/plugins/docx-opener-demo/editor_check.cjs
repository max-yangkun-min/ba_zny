// Execute the shipped editor script, including notifications deferred by a busy call.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(`${__dirname}/editor.html`, 'utf8');
const elements = new Map();
let listener, confirmResult = false, confirmations = 0;
const parent = { postMessage() {} };
const context = vm.createContext({
  parent,
  document: {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
    querySelectorAll() { return []; },
  },
  window: { addEventListener(name, callback) { assert.equal(name, 'message'); listener = callback; } },
  confirm() { confirmations++; return confirmResult; },
});
vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
vm.runInContext('let loads=0; load=async()=>{loads++;dirty=false};', context);
const evaluate = (code) => vm.runInContext(code, context);
function changed(revision) {
  listener({ source: parent, data: { jsonrpc: '2.0', method: 'ui/notifications/tool-input',
    params: { arguments: { file: { path: '通知.docx', name: '通知.docx', revision } } } } });
}
changed('r1');
assert.equal(evaluate('loads'), 1);
evaluate('dirty=true');
changed('r2');
assert.equal(evaluate('loads'), 1);
assert.equal(evaluate('dirty'), true);
assert.equal(elements.get('status').textContent, '文件已被更新，点击重新加载会放弃未保存的修改');
assert.equal(confirmations, 0);
elements.get('reload').onclick();
assert.equal(confirmations, 1);
assert.equal(evaluate('loads'), 1);
confirmResult = true;
elements.get('reload').onclick();
assert.equal(evaluate('loads'), 2);
changed('r2');
assert.equal(evaluate('loads'), 2); // Unchanged version does not reload.
changed('r3');
assert.equal(evaluate('loads'), 3); // Clean editor reloads automatically.
evaluate('dirty=true;busy=true;model={document_id:"demo"};call=async()=>{throw new Error("conflict")};');
changed('r4');
assert.equal(evaluate('pendingReload'), true);
(async () => {
  await evaluate('save()'); // Its finally must preserve a dirty draft after failure.
  assert.equal(evaluate('loads'), 3);
  assert.equal(evaluate('dirty'), true);
  assert.equal(evaluate('pendingReload'), false);
  assert.equal(elements.get('status').textContent, '文件已被更新，点击重新加载会放弃未保存的修改');
  for (const message of ['请求失败（409 Conflict）', '这份文件已被修改，已另存为一份副本']) {
    evaluate(`call=async()=>{throw new Error(${JSON.stringify(message)})}`);
    await evaluate('save()');
    assert.equal(elements.get('status').textContent, '文件已被更新，你的修改已另存为副本，请重新加载后再编辑');
    assert.equal(evaluate('dirty'), true);
  }
  evaluate('call=async()=>{throw new Error("文件已被修改。请保留当前修改")};');
  await evaluate('save()');
  assert.equal(elements.get('status').textContent, '文件已被更新，请保留当前修改，再重新加载后编辑');
  evaluate('call=async()=>{throw new Error("500 Internal Server Error /private/internal")};');
  await evaluate('save()');
  assert.equal(elements.get('status').textContent, '保存没有成功，请稍后重试');
  console.log('PASS: editor clean/dirty notifications, reload confirmation, deferred conflict, business error messages');
})().catch((error) => { console.error(error); process.exitCode = 1; });
