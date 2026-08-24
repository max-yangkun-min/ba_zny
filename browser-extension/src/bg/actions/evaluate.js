// 用户明确要求时，在当前绑定网页的主执行上下文运行 JavaScript。
import { cdp } from "../cdp.js";

export const EVALUATE_TIMEOUT_MS = 10_000;
export const MAX_EVALUATE_SCRIPT_CHARS = 100_000;
export const MAX_EVALUATE_RESULT_BYTES = 1_000_000;

function javascriptError(details = {}) {
  return details.exception?.description || details.text || "JavaScript execution failed";
}

function serializedResultBytes(value) {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? new TextEncoder().encode(serialized).byteLength : null;
  } catch {
    return null;
  }
}

export async function executeEvaluate(tabId, args = {}, runCdp = cdp) {
  const script = typeof args.script === "string" ? args.script.trim() : "";
  if (!script) {
    return { error: "evaluate requires a non-empty JavaScript script", code: "invalid_args" };
  }
  if (script.length > MAX_EVALUATE_SCRIPT_CHARS) {
    return {
      error: `JavaScript script exceeds ${MAX_EVALUATE_SCRIPT_CHARS} characters`,
      code: "invalid_args",
    };
  }

  const response = await runCdp(
    tabId,
    "Runtime.evaluate",
    {
      expression: `(async () => {\n${script}\n})()`,
      awaitPromise: true,
      returnByValue: true,
      timeout: EVALUATE_TIMEOUT_MS,
      disableBreaks: true,
    },
    { timeout: EVALUATE_TIMEOUT_MS + 1_000 },
  );

  if (response?.exceptionDetails) {
    return {
      error: javascriptError(response.exceptionDetails),
      code: "javascript_error",
    };
  }

  const remote = response?.result || {};
  if (Object.prototype.hasOwnProperty.call(remote, "unserializableValue")) {
    const resultBytes = serializedResultBytes(remote.unserializableValue);
    if (resultBytes === null || resultBytes > MAX_EVALUATE_RESULT_BYTES) {
      return {
        error: `JavaScript result exceeds ${MAX_EVALUATE_RESULT_BYTES} bytes`,
        code: "result_too_large",
      };
    }
    return {
      result: remote.unserializableValue,
      result_type: remote.type || "unknown",
      unserializable: true,
    };
  }
  if (remote.type === "undefined") {
    return { result: null, result_type: "undefined" };
  }
  if (!Object.prototype.hasOwnProperty.call(remote, "value")) {
    return {
      error: "JavaScript result cannot be serialized; return a JSON-compatible value instead",
      code: "unsupported_result",
    };
  }
  const resultBytes = serializedResultBytes(remote.value);
  if (resultBytes === null) {
    return {
      error: "JavaScript result cannot be serialized; return a JSON-compatible value instead",
      code: "unsupported_result",
    };
  }
  if (resultBytes > MAX_EVALUATE_RESULT_BYTES) {
    return {
      error: `JavaScript result exceeds ${MAX_EVALUATE_RESULT_BYTES} bytes`,
      code: "result_too_large",
    };
  }
  return {
    result: remote.value,
    result_type: remote.type || "undefined",
  };
}
