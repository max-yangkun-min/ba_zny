import { Worker } from 'node:worker_threads';

// No host callbacks: generated logic receives JSON and returns a proposed result/change set.
const runner = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const { getQuickJS } = await import('quickjs-emscripten');
  const module = await getQuickJS();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + 500;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const context = runtime.newContext();
  try {
    const result = context.evalCode('JSON.stringify((' + workerData.code + ')(' + JSON.stringify(workerData.input) + '))');
    if (result.error) {
      const error = context.dump(result.error); result.error.dispose();
      throw new Error(error?.message || '业务逻辑执行失败');
    }
    const value = context.getString(result.value); result.value.dispose();
    if (Buffer.byteLength(value) > 64000) throw new Error('业务结果过大');
    parentPort.postMessage({ value: JSON.parse(value) });
  } finally { context.dispose(); runtime.dispose(); }
})().catch(error => parentPort.postMessage({ error: String(error.message).slice(0, 500) }));
`;
let active = 0;
export async function executeModLogic(code: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
  if (Buffer.byteLength(code) > 128000 || Buffer.byteLength(JSON.stringify(input)) > 1024000) throw new Error('业务逻辑或输入过大');
  if (signal?.aborted) throw new Error('业务动作已取消');
  if (active >= 4) throw new Error('业务执行繁忙，请稍后重试');
  active++;
  try { return await new Promise((resolve, reject) => {
    const worker = new Worker(runner, { eval: true, workerData: { code, input }, resourceLimits: { maxOldGenerationSizeMb: 48 } });
    const finish = (error?: Error, value?: unknown) => {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      void worker.terminate(); error ? reject(error) : resolve(value);
    };
    const cancel = () => finish(new Error('业务动作已取消'));
    const timer = setTimeout(() => finish(new Error('业务动作执行超时')), 2000);
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('message', message => finish(message.error ? new Error(message.error) : undefined, message.value));
    worker.once('error', error => finish(error));
    worker.once('exit', code => { if (code) finish(new Error('业务执行已停止')); });
  }); } finally { active--; }
}
