import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const tool = { tool: 'session:market/daily', codeName: 'ba.lazytools.session_market.daily',
 declaration: 'daily(args: {codes: string[]}): Promise<{bars: number[]}>' };
const declarations = `declare const ba: {lazytools: {session_market: {
 daily(args: {codes: string[]}): Promise<{bars: number[]}>;
 screen(args: {bars: number[]}): Promise<{selected: number[]}>;
}}}; declare function text(v: unknown): void; declare function artifact(p: string): void;`;
async function execute(code, { force = false, invoke = () => ({ bars: [1, 2, 5] }), setup } = {}) {
 const cwd = await mkdtemp(path.join(tmpdir(), 'ba-code-'));
 if (setup) await setup(cwd);
 const child = spawn(process.execPath, [fileURLToPath(new URL('./runtime.mjs', import.meta.url))], {cwd});
 const events = []; let calls = 0; let stderr = '';
 child.stderr.on('data', d => stderr += d);
 try {
  const result = await new Promise((resolve, reject) => {
   child.on('error', reject); child.on('exit', code => reject(new Error(`exit ${code}: ${stderr}`)));
   createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line); events.push(message);
    if (message.kind === 'call') {
     calls++;
     Promise.resolve().then(() => invoke(message)).then(value => child.stdin.write(JSON.stringify({ id: message.id, value }) + '\n'), error => child.stdin.write(JSON.stringify({ id: message.id, error: String(error) }) + '\n'));
    }
    if (message.kind === 'done') resolve(message);
   });
   child.stdin.write(JSON.stringify({ code, declarations, cwd, auditDir: path.join(cwd, 'audit'), force,
    tools: [tool, { ...tool, tool: 'session:market/screen', codeName: 'ba.lazytools.session_market.screen' }] }) + '\n');
  });
  return { ...result, calls, events };
 } finally { const closed = new Promise(resolve => child.once('close', resolve)); if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed; } await rm(cwd, { recursive: true, force: true }); }
}

for (const [name, code, expected] of [
 ['missing required', 'await ba.lazytools.session_market.daily({});', 'codes'],
 ['wrong type', 'await ba.lazytools.session_market.daily({codes: 42});', 'number'],
 ['wrong tool', 'await ba.lazytools.session_market.absent({});', 'absent'],
 ['output field', 'const x = await ba.lazytools.session_market.daily({codes: []}); text(x.nope);', 'nope'],
 ['cross tool', 'const x = await ba.lazytools.session_market.daily({codes: []}); await ba.lazytools.session_market.screen({bars: x.bars.map(String)});', 'string[]'],
 ['syntax', 'await ba.lazytools.session_market.daily({codes: []}); const = ;', 'expected'],
]) test(name + ' has no effects', async () => {
 const r = await execute(code);
 assert.equal(r.status, 'precheck_error'); assert.equal(r.calls, 0);
 assert(r.diagnostics.some(d => d.message.includes(expected)), JSON.stringify(r.diagnostics));
 assert(r.diagnostics.some(d => d.line > 0 && d.column > 0));
});
test('batch processing only prints selected summary', async () => {
 const r = await execute(`const r = await ba.lazytools.session_market.daily({codes: ['A']});
 function screen(b: number[]) { return b.filter(x => x > 2); }
 text({count: r.bars.length, selected: screen(r.bars)});`);
 assert.equal(r.status, 'completed'); assert.equal(r.calls, 1);
 assert.deepEqual(r.events.filter(e => e.kind === 'text').map(e => e.value), [{count: 3, selected: [5]}]);
});
test('force attempts execution; parse errors still block', async () => {
 const r = await execute('text((42 as string));', { force: true });
 assert.equal(r.status, 'completed'); assert(r.diagnostics.length);
 const bad = await execute('await ba.lazytools.session_market.daily({codes: []}); const =;', { force: true });
 assert.equal(bad.status, 'compile_error'); assert.equal(bad.calls, 0);
});
test('Promise.all, loops, catch tool errors', async () => {
 const r = await execute(`const replies = await Promise.all(['A','B'].map(code => ba.lazytools.session_market.daily({codes:[code]}))); text(replies.length);
 try { await ba.lazytools.session_market.screen({bars:[]}); } catch(e) { text(String(e)); }`, {
 invoke: call => { if (call.tool.endsWith('/screen')) throw new Error('bad data'); return {bars:[1]}; },
 });
 assert.equal(r.status, 'completed'); assert.equal(r.calls, 3);
 assert(r.events.some(e => e.kind === 'text' && String(e.value).includes('bad data')));
});
for (const code of [
 "import './compute.mts';",
 "import {readFile} from 'node:fs/promises';",
 "await import('node:fs');",
 "if (false) { await import('./compute.mts'); }",
 "type T = import('./compute.mts').T;",
 "function nested() { return import('node:process'); }",
 "export const x = 1;",
]) for (const force of [false,true]) test('no imports or exports even force: '+code+' '+force, async () => {
 const r = await execute("await ba.lazytools.session_market.daily({codes:[]});\n"+code,{force});
 assert.equal(r.status,'precheck_error'); assert.equal(r.calls,0);
 assert(r.diagnostics.some(d=>d.code==='BA_MODULE_NOT_SUPPORTED'));
});

test('program cannot load Node, eval or Function even force', async () => {
 const r = await execute(`text([typeof process,typeof require]);
 try { ({}).constructor.constructor('return process')(); } catch(e) { text('blocked'); }`,{force:true});
 assert.equal(r.status,'completed'); assert.equal(r.calls,0);
 assert.deepEqual(r.events.filter(e=>e.kind==='text').map(e=>e.value),[['undefined','undefined'],'blocked']);
});

test('artifact returns a sandbox path reference', async () => {
 const r = await execute("artifact('table.json');");
 assert.equal(r.status,'completed');
 assert.equal(path.basename(r.events.find(e=>e.kind==='text').value.artifact),'table.json');
});

test('invalid artifact cannot expose a host error or module loader', async () => {
 const r = await execute(`try { artifact({}); } catch(e) {
   try { e.constructor.constructor('return process')(); } catch(e) { text('blocked'); }
 }`, {force:true});
 assert.equal(r.status,'completed');
 assert.deepEqual(r.events.filter(e=>e.kind==='text').map(e=>e.value),['blocked']);
});
