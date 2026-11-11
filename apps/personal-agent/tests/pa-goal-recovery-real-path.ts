// Historical rows are fixtures; recovery admission, runner, tool RPC and publications are real.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow } from '../server/store.js';
import { recoverGoals } from '../server/goal-recovery.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
let store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'pa', url: `blade-rpc://${main.id}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ pa: store.decrypt(main.capability) }));
function openEngine() {
  const engine = new Engine(store, config);
  engine.wake = () => {}; engine.prepareMain = () => {};
  engine.blade.ensureConfiguration = async () => true;
  engine.modelSettings.sendOptions = async () => ({});
  return engine;
}
let engine = openEngine();
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 20000;
  while (!await check()) {
    assert.ok(Date.now() < end, label);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
try {
  const goal = engine.goals.create('u', { title: '待接管的历史目标' }, { actor: 'main', origin: 'user', conversationId: main.id }, '原用户要求');
  const old = store.createConversation('u', '已退役目标负责人', null, 'assistant');
  store.run("UPDATE conversations SET role='goal' WHERE id=?", old.id);
  store.db.exec('ALTER TABLE goals ADD COLUMN lead_conversation_id TEXT');
  store.run('UPDATE goals SET lead_conversation_id=? WHERE id=?', old.id, goal.id);
  const questionId = store.insertMessage('u', 'assistant', 'Old frequency?', [], { source: old.id, askUserQuestion: {
    toolCallId: 'retired-tool-call', status: 'waiting', answer: null, questions: [{ question: 'Old frequency?', multiSelect: false, options: [{ label: 'Daily', description: 'Every day' }, { label: 'Wait', description: 'Do not resume' }] }],
  } });
  recoverGoals(store, engine.goals);
  const recovery = store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.goalRecovery.goalId')=?", goal.id)!;
  engine.close(); store.close();
  store = new Store(directory, config); engine = openEngine();
  recoverGoals(store, engine.goals);
  assert.equal(store.all("SELECT id FROM commands WHERE json_extract(payload,'$.goalRecovery.goalId')=?", goal.id).length, 1);
  const session = await engine.blade.connect(main.id);
  const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
  const caller = createRouter(engine).createCaller({ owner: 'u', engine });
  async function finish(commandId: string, marker: string) {
    const payload = JSON.parse(store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!.payload);
    await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes(marker)), 'runner -> tool -> PA timeline');
    await until(async () => {
      const receipt = await session.getDelivery(payload.prepared.requestId);
      return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01', receipt.executionId);
    }, 'exact request consumed and execution terminal');
    await until(() => !session.getState().isStreaming && ['completed','failed','interrupted'].includes(session.getState().status ?? ''), 'live execution also terminal');
    await processMain();
    const run = store.ledger.run(commandId)!;
    assert.equal(run.status, 'completed'); assert.ok(run.execution_id);
    return { requestId: payload.prepared.requestId, executionId: run.execution_id };
  }
  await caller.send({ requestId: crypto.randomUUID(), content: 'user-before-recovery', attachments: [] });
  const user = store.get<CommandRow>("SELECT * FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")!;
  await processMain();
  assert.equal(store.get<CommandRow>('SELECT * FROM commands WHERE id=?', recovery.id)!.status, 'pending');
  const first = await finish(user.id, 'user-before-recovery');
  await processMain();
  const recovered = await finish(recovery.id, '请接管原目标负责人的工作');
  assert.equal(store.question('u', questionId)?.status, 'waiting');
  await caller.answerQuestion({ messageId: questionId, answer: { selections: { 0: [0] }, custom: {} } });
  const answer = store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.questionReply')=?", questionId)!;
  assert.equal(answer.kind, 'user');
  await processMain();
  const answered = await finish(answer.id, 'Old frequency?');
  assert.equal(store.question('u', questionId)?.status, 'answered');
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.equal(facts.entries.some((entry: { kind: string }) => entry.kind === 'ask_user_answer'), false);
  await caller.send({ requestId: crypto.randomUUID(), content: 'next-after-recovery', attachments: [] });
  const next = store.get<CommandRow>("SELECT * FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")!;
  await processMain();
  const last = await finish(next.id, 'next-after-recovery');
  assert.equal(new Set([first.executionId, recovered.executionId, answered.executionId, last.executionId]).size, 4);
  assert.equal(store.tasks('u').length, 0, 'handoff does not dispatch business work');
  console.log(JSON.stringify({ first, recovered, answered, last, publications: store.all('SELECT * FROM activity_publications') }));
} finally { engine.close(); store.close(); }
