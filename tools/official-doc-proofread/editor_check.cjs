// Execute the shipped editor script, including notifications deferred by a busy call.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const shipped = fs.readFileSync(`${__dirname}/../../builtin/plugins/official-doc-proofread/editor.html`, 'utf8');
assert.ok(Buffer.byteLength(shipped)<2*1024*1024);
const script = fs.readFileSync(`${__dirname}/src/editor.js`, 'utf8').replace(/^import .*?;\n/, '');
class Element {
  constructor(tag='div') { this.tagName=tag; this.children=[]; this.dataset={}; this.style={setProperty(){}}; this.attributes={}; this._text=''; this.className=''; this.classList={add:(v)=>{this.className+=' '+v},remove:(v)=>{this.className=this.className.split(' ').filter(x=>x!==v).join(' ')},toggle:(v,on)=>{this.classList.remove(v);if(on)this.classList.add(v)}}; }
  set textContent(v){this._text=String(v);this.children=[]} get textContent(){return this._text+this.children.map(c=>c.textContent).join('')}
  get innerText(){return this.textContent}
  append(...nodes){this.children.push(...nodes)} replaceChildren(...nodes){this._text='';this.children=nodes}
  setAttribute(k,v){this.attributes[k]=v} addEventListener(){} focus(){} scrollIntoView(){}
  querySelectorAll(selector){const selectors=selector.split(',');const matches=n=>selectors.some(s=>s==='mark'?n.tagName==='mark':s==='[data-resolve]'?!!n.dataset.resolve:s.startsWith('.')?n.className.split(' ').includes(s.slice(1)):false);return this.children.flatMap(n=>[...(matches(n)?[n]:[]),...n.querySelectorAll(selector)])}
}
const elements = new Map();
let listener;
const parent = { postMessage() {} };
const document = {
  getElementById(id) {if(!elements.has(id))elements.set(id,new Element());return elements.get(id)},
  createElement(tag){return new Element(tag)},createTextNode(text){const n=new Element('#text');n.textContent=text;return n},
  querySelectorAll(selector){return [...elements.values()].flatMap(n=>n.querySelectorAll(selector))},
  querySelector(selector){return this.getElementById(selector)},addEventListener(){}
};
const context = vm.createContext({parent,document,window:{addEventListener(name,callback){if(name==='message')listener=callback}}});
vm.runInContext(script, context);
vm.runInContext('render=async()=>{}',context);
vm.runInContext('let loads=0; load=async()=>{loads++;dirty=false;documentReady=true};', context);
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

elements.get('reload').onclick();
assert.equal(elements.get('reload-choice').hidden,false);
elements.get('keep-draft').onclick();
assert.equal(evaluate('loads'), 1);

elements.get('reload').onclick();
elements.get('discard-draft').onclick();
assert.equal(evaluate('loads'), 2);
changed('r2');
assert.equal(evaluate('loads'), 2); // Unchanged version does not reload.
changed('r3');
assert.equal(evaluate('loads'), 3); // Clean editor reloads automatically.
evaluate('dirty=true;busy=true;model={document_id:"demo",paragraphs:[]};call=async()=>{throw new Error("conflict")};');
changed('r4');
assert.equal(evaluate('pendingReload'), true);
(async () => {
  await evaluate('busy=false;save()'); // Its finally must preserve a dirty draft after failure.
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
  // Both notification orderings must preserve the acknowledged save, while an
  // external revision arriving during save still reloads the clean document.
  evaluate('dirty=true;busy=true;call=async()=>{savedRevision="self-save";return {saved:true}}');
  changed('self-save');
  evaluate('busy=false');
  const beforeSelf = evaluate('loads');
  await evaluate('save()');
  assert.equal(evaluate('loads'), beforeSelf);
  assert.equal(elements.get('status').textContent, '已保存');
  evaluate('dirty=true;call=async()=>{savedRevision="later-save";return {saved:true}}');
  await evaluate('save()');
  changed('later-save');
  assert.equal(evaluate('loads'), beforeSelf);
  evaluate('dirty=true;busy=true;call=async()=>{savedRevision="own-save";return {saved:true}}');
  changed('external-save');
  evaluate('busy=false');
  await evaluate('save()');
  assert.equal(evaluate('loads'), beforeSelf+1);
  changed('own-save'); // Restore the old content after the external change.
  assert.equal(evaluate('loads'), beforeSelf+2);
  evaluate('dirty=true;call=async()=>{savedRevision="A";return {saved:true}}');
  await evaluate('save()');
  const afterSave = evaluate('loads');
  changed('A');
  assert.equal(evaluate('loads'), afterSave);
  changed('B');
  changed('A');
  assert.equal(evaluate('loads'), afterSave+2);
  console.log('PASS: clean/dirty notifications, reload confirmation, deferred conflict and business errors; renderer exercised with real Word in browser');
})().catch((error) => { console.error(error); process.exitCode = 1; });
