import variant from '@jitl/quickjs-wasmfile-release-sync';
import wasmLocation from '@jitl/quickjs-wasmfile-release-sync/wasm?url';
import { newVariant, newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

const module = newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmLocation }));
self.onmessage = async ({ data }) => {
  const runtime = (await module).newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024); runtime.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + 500;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const context = runtime.newContext();
  try {
    const result = context.evalCode(`JSON.stringify((${data.code})(${JSON.stringify(data.input)}))`);
    if (result.error) {
      const error = context.dump(result.error); result.error.dispose();
      throw new Error(error?.message || '组件执行失败');
    }
    const output = context.getString(result.value); result.value.dispose();
    if (output.length > 64000) throw new Error('组件输出过大');
    self.postMessage({ value: JSON.parse(output) });
  } catch (error) { self.postMessage({ error: (error as Error).message }); }
  finally { context.dispose(); runtime.dispose(); }
};
