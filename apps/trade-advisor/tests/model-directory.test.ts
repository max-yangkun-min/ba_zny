import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveModel} from '../server/ba/models.js';
test('short model name resolves the actual provider ID without choosing another family',()=>{
  const directory={models:[{id:'upstream/blade-35b'},{id:'upstream/deepseek-4.1-flash'},{id:'upstream/box22/deepseek-v4-flash-0731'}],default:'upstream/blade-35b'};
  assert.equal(resolveModel(directory,'deepseek-4.1-flash'),'upstream/deepseek-4.1-flash');
  assert.equal(resolveModel(directory,'upstream/deepseek-4.1-flash'),'upstream/deepseek-4.1-flash');
  assert.throws(()=>resolveModel(directory,'old-provider/deepseek-4.1-flash'),/无法使用/);
  assert.throws(()=>resolveModel(directory,'missing-model'),/无法使用/);
});
test('unavailable exact selection and ambiguous providers do not silently change model',()=>{
  const models=[{id:'a/deepseek-4.1-flash'},{id:'b/deepseek-4.1-flash'}];
  assert.throws(()=>resolveModel({models,default:models[0].id},'deepseek-4.1-flash'),/多个供应商/);
  assert.throws(()=>resolveModel({models,unavailableModelIds:[models[0].id]},models[0].id),/不可用/);
  assert.equal(resolveModel({models,unavailableProviderIds:['b']},'deepseek-4.1-flash'),models[0].id);
  assert.throws(()=>resolveModel({models,unavailableProviderIds:['a','b']},'deepseek-4.1-flash'),/无法使用/);
});
