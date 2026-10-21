import test from 'node:test';
import assert from 'node:assert/strict';
import {ApiError} from '../server/store.js';
import {toolFeedback} from '../server/app/tool-feedback.js';
import type {AppTool} from '../server/market/tools.js';
test('expected application feedback reaches MCP as an error result, while unexpected errors stay behind the SDK mask',async()=>{
  let failure:Error=new ApiError('请提供 decisionArtifact；凭据 TDX-test-only 不应回显',422);
  const tool:AppTool={name:'submit_fixture',description:'controlled fixture',inputSchema:{type:'object'},outputSchema:{type:'object'},handler:async()=>{throw failure;}};
  const [wrapped]=toolFeedback([tool]),context={sessionId:'controlled-session',signal:new AbortController().signal};
  const result=await wrapped.handler({},context);assert.equal(result.isError,true);assert.match((result.content[0] as any).text,/decisionArtifact/);assert.doesNotMatch(JSON.stringify(result),/TDX-test-only/);assert.equal(result.structuredContent,undefined);
  failure=new Error('unit-internal-error');await assert.rejects(wrapped.handler({},context),/unit-internal-error/);
});
