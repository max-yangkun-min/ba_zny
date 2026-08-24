import assert from "node:assert/strict";

globalThis.chrome = {
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async () => ({}),
    onDetach: { addListener: () => {} },
  },
};

const {
  EVALUATE_TIMEOUT_MS,
  MAX_EVALUATE_RESULT_BYTES,
  MAX_EVALUATE_SCRIPT_CHARS,
  executeEvaluate,
} = await import("../src/bg/actions/evaluate.js");

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("wraps script in an async function and returns a JSON value", async () => {
  const calls = [];
  const runCdp = async (...args) => {
    calls.push(args);
    return { result: { type: "object", value: ["a", "b"] } };
  };
  const result = await executeEvaluate(7, { script: "return await Promise.resolve(['a', 'b'])" }, runCdp);

  assert.deepEqual(result, { result: ["a", "b"], result_type: "object" });
  assert.equal(calls[0][0], 7);
  assert.equal(calls[0][1], "Runtime.evaluate");
  assert.match(calls[0][2].expression, /async \(\) =>/);
  assert.match(calls[0][2].expression, /return await Promise\.resolve/);
  assert.equal(calls[0][2].awaitPromise, true);
  assert.equal(calls[0][2].returnByValue, true);
  assert.equal(calls[0][2].timeout, EVALUATE_TIMEOUT_MS);
});

await check("returns undefined explicitly", async () => {
  const result = await executeEvaluate(
    7,
    { script: "document.body.dataset.ready = '1'" },
    async () => ({ result: { type: "undefined" } }),
  );
  assert.deepEqual(result, { result: null, result_type: "undefined" });
});

await check("preserves unserializable primitive values as text", async () => {
  const result = await executeEvaluate(
    7,
    { script: "return NaN" },
    async () => ({ result: { type: "number", unserializableValue: "NaN" } }),
  );
  assert.deepEqual(result, { result: "NaN", result_type: "number", unserializable: true });
});

await check("rejects oversized unserializable primitive values", async () => {
  const result = await executeEvaluate(
    7,
    { script: "return BigInt('9'.repeat(1000001))" },
    async () => ({
      result: { type: "bigint", unserializableValue: "9".repeat(MAX_EVALUATE_RESULT_BYTES) },
    }),
  );
  assert.equal(result.code, "result_too_large");
  assert.match(result.error, new RegExp(String(MAX_EVALUATE_RESULT_BYTES)));
});

await check("rejects remote objects without a serialized value", async () => {
  for (const remote of [
    { type: "object", subtype: "node", description: "div#app" },
    { type: "function", description: "() => 1" },
    { type: "symbol", description: "Symbol(test)" },
  ]) {
    const result = await executeEvaluate(
      7,
      { script: "return document.body" },
      async () => ({ result: remote }),
    );
    assert.equal(result.code, "unsupported_result");
    assert.match(result.error, /JSON-compatible/);
  }
});

await check("rejects oversized serialized results before WebSocket transport", async () => {
  const result = await executeEvaluate(
    7,
    { script: "return 'x'.repeat(1000001)" },
    async () => ({
      result: { type: "string", value: "x".repeat(MAX_EVALUATE_RESULT_BYTES) },
    }),
  );
  assert.equal(result.code, "result_too_large");
  assert.match(result.error, new RegExp(String(MAX_EVALUATE_RESULT_BYTES)));
});

await check("maps JavaScript exceptions to a structured action error", async () => {
  const result = await executeEvaluate(
    7,
    { script: "throw new Error('boom')" },
    async () => ({
      exceptionDetails: {
        text: "Uncaught",
        exception: { description: "Error: boom\n    at <anonymous>:2:7" },
      },
    }),
  );
  assert.equal(result.code, "javascript_error");
  assert.match(result.error, /Error: boom/);
});

await check("rejects empty and oversized scripts before CDP", async () => {
  let called = false;
  const runCdp = async () => {
    called = true;
    return {};
  };
  assert.equal((await executeEvaluate(7, { script: "  " }, runCdp)).code, "invalid_args");
  assert.equal(
    (await executeEvaluate(7, { script: "x".repeat(MAX_EVALUATE_SCRIPT_CHARS + 1) }, runCdp)).code,
    "invalid_args",
  );
  assert.equal(called, false);
});

console.log(`\nbg-actions-evaluate: ${passed} 项全部通过`);
