import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionSetupError} from '@blade-hq/agent-client';
import {sessionDefinition,executionFailure,turnNeedsInput,runtimeFailure} from '../server/v2-session.js';
import type {Job} from '../shared/v2.js';

test('Declared session includes required layouts and execution mode without rewriting frozen strategy',()=>{
  const files=[{path:'SKILL.md',content:'# unchanged'},{path:'compute.py',content:'print(1)'}];
  const job={kind:'validate',model:'selected-model',input:{package:{name:'strategy',files}}} as Job;
  const declaration=sessionDefinition(job);
  const solution=declaration.solution.files.find(f=>f.path==='solution.yaml')!.content;
  const role=declaration.solution.files.find(f=>f.path==='roles/researcher/role.yaml')!.content;
  assert.match(solution,/^layout_type: default$/m);
  assert.match(role,/^layout_type: default$/m);
  assert.match(solution,/^initial_mode: executing$/m);
  assert.match(solution,/^skill_tools_enabled: true$/m);
  assert.equal(declaration.config.model,job.model);
  assert.deepEqual(declaration.skills[0].files,files);
});
test('SDK setup failure reports the actual stage and hides credentials and internal asset paths',()=>{
  const error=new SessionSetupError('Solution 准备失败：/app/workspace/session-assets/solutions/private/file.yaml 缺少 layout_type secret-pat','solution');
  const message=executionFailure(error,'unknown','secret-pat');
  assert.match(message,/研究准备失败/);
  assert.doesNotMatch(message,/layout_type|Solution|BA/);
  assert.doesNotMatch(message,/secret-pat|\/app\/workspace/);
});
test('Paused turns and pending questions are not mistaken for completed or failed tasks',()=>{
  assert.equal(turnNeedsInput('paused',{status:'waiting_for_input',messages:[]}),true);
  assert.equal(turnNeedsInput('completed',{status:null,messages:[{tool_calls:[{status:'awaiting_answer'}]}]}),true);
  assert.equal(turnNeedsInput('completed',{status:'completed',messages:[]}),false);
  assert.equal(turnNeedsInput('completed',{status:'completed',messages:[{tool_calls:[{id:'answered',status:'awaiting_answer'}]}],askAnswers:{answered:{}}}),false);
});
test('Provider billing failures explain the blocker and other runtime errors hide credentials',()=>{
  assert.match(runtimeFailure('403 AccountOverdueError')!,/模型服务账户余额不足/);
  assert.equal(runtimeFailure(null),null);
  assert.doesNotMatch(runtimeFailure('bad secret-token','secret-token')!,/secret-token/);
});
test('Strategy creation does not install or follow the old stock execution skill',()=>{
  const declaration=sessionDefinition({kind:'generate',model:'box22/model',input:{package:{name:'base',files:[{path:'SKILL.md',content:'execute stocks'}]}}} as Job);
  assert.deepEqual(declaration.skills,[]);
  assert.match(declaration.solution.files.find(f=>f.path.endsWith('AGENTS.md.j2'))!.content,/禁止调用 data/);
});
