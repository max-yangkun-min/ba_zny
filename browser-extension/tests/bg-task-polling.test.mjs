import assert from "node:assert/strict";
import { test } from "node:test";
import { pollBotTask, sendBotTask } from "../src/bg/task-polling.js";

const requestId = "task-request";
const executionId = "task-run";
const receipt = { status: "accepted", requestId };
const consumed = { status: "consumed", requestId, executionId };
const terminal = (status, data) => ({ kind: "run_end", run_id: executionId, status, ...data });
const message = (id, role, content, extra) => ({ id, kind: "message", message: { role, content }, ...extra });
const previous = message("old", "assistant", "上一轮结果");
const questions = [{ question: "继续吗？", options: [{ label: "继续" }] }];
const question = {
  id: "question-message", kind: "message", input_run_id: executionId,
  message: { role: "assistant", tool_calls: [{
    id: "native-question", function: { name: "builtin:AskUserQuestion", arguments: JSON.stringify({ questions }) },
  }] },
};

function harness(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const controller = new AbortController();
  const signal = controller.signal;
  t.after(() => controller.abort());
  const calls = [];
  const updates = [];
  const client = { sessions: {}, chat: {} };
  for (const [name, impl] of Object.entries({
    getRequestEvidence: () => consumed, getRunResult: () => null,
    getMessages: () => { throw new Error("Unexpected messages call"); },
    getSession: () => ({ status: "idle" }),
    send: (_sid, _message, options) => ({ status: "accepted", requestId: options.requestId }),
    ...overrides,
  })) {
    const owner = name === "send" ? client.chat : client.sessions;
    owner[name] = async (...args) => {
      calls.push([name, ...args]);
      return impl(...args);
    };
  }
  async function tick(ms = 1500) {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  }
  function poll(task = { receipt }) {
    pollBotTask(client, "session", task, { signal, publish: (update) => updates.push(update), onEnd() {} });
  }
  return { client, signal, poll, tick, updates, calls, stop: () => controller.abort() };
}

test("polls exact execution and shows pending after five minutes without a run_end", async (t) => {
  let result = null;
  const h = harness(t, { getRunResult: () => result });
  h.poll();
  await h.tick();
  await h.tick(5 * 60 * 1000);
  assert.deepEqual(h.updates, [{ phase: "pending_check" }]);
  assert.deepEqual(h.calls.map(([name, , id]) => [name, id]), [
    ["getRequestEvidence", requestId], ["getRunResult", executionId], ["getRunResult", executionId],
  ]);
  result = terminal("completed", { output: "本轮结果" });
  await h.tick(5000);
  assert.deepEqual(h.updates.at(-1), { phase: "done", text: "本轮结果" });
});

test("loads only scoped messages for a waiting question and sends its native answer with a new receipt", async (t) => {
  let result = terminal("waiting_for_input");
  const h = harness(t, {
    getRequestEvidence: (_sid, id) => ({ status: "not_found", requestId: id }),
    getRunResult: () => result,
    getMessages: () => [previous, question, ...(result.status === "completed"
      ? [message("new", "assistant", "回答后完成", { input_run_id: executionId })] : [])],
    send: (_sid, _text, options) => ({ status: "accepted", requestId: options.requestId, executionId }),
  });
  h.poll({ receipt: { ...receipt, executionId } });
  await h.tick();
  assert.deepEqual(h.updates, [{ phase: "askuser", toolCallId: "native-question", questions }]);
  const askuserAnswer = { tool_call_id: "native-question", selections: { 0: [0] } };
  const task = await sendBotTask(h.client, "session", "继续", { signal: h.signal, askuserAnswer });
  assert.notEqual(task.receipt.requestId, requestId);
  assert.equal(task.receipt.executionId, executionId);
  assert.deepEqual(h.calls.find(([name]) => name === "send")[3].askuserAnswer, askuserAnswer);
  result = terminal("completed");
  await h.tick();
  assert.deepEqual(h.updates.at(-1), { phase: "done", text: "回答后完成" });
  assert.ok(h.calls.filter(([name]) => name === "getMessages").every(([, , options]) => options.inputRunId === executionId));
});

for (const ignoresToolFilter of [false, true]) {
  test(`follows a side-panel answer when messages ${ignoresToolFilter ? "ignore" : "honor"} the tool filter`, async (t) => {
    const resumedId = "answer-run";
    const answer = { kind: "ask_user_answer", data: { tool_call_id: "native-question" }, run_id: resumedId };
    // Even an indexed response may include answers for other questions in a related run.
    const otherAnswer = { ...answer, data: { tool_call_id: "another-question" }, run_id: "unrelated" };
    let accepted = false;
    let complete = false;
    const h = harness(t, {
      getRunResult: (_sid, id) => id === executionId ? terminal("waiting_for_input") :
        complete ? { kind: "run_end", run_id: id, status: "completed", output: "侧栏回答后完成" } : null,
      getMessages: (_sid, { toolCallId }) => {
        if (!toolCallId) return [question];
        assert.equal(toolCallId, "native-question");
        const entries = [question, otherAnswer];
        if (ignoresToolFilter) entries.push(previous, { ...answer, run_id: undefined });
        if (accepted) entries.push(answer);
        return entries;
      },
    });
    h.poll();
    await h.tick();
    await h.tick();
    assert.ok(h.updates.every(({ phase }) => phase === "askuser"));
    accepted = true;
    await h.tick();
    assert.deepEqual(h.updates.at(-1), { phase: "answer_accepted", toolCallId: "native-question" });
    await h.tick();
    complete = true;
    await h.tick();
    assert.deepEqual(h.updates.at(-1), { phase: "done", text: "侧栏回答后完成" });
    assert.deepEqual(h.calls.filter(([name]) => name === "getRunResult").map(([, , id]) => id),
      [executionId, executionId, executionId, resumedId, resumedId]);
    assert.deepEqual(h.calls.filter(([name]) => name === "getMessages").map(([, , options]) =>
      options.inputRunId ?? options.toolCallId), [executionId, "native-question", "native-question"]);
  });
}

for (const status of ["failed", "interrupted"]) {
  test(`relays an authoritative ${status} as failed and stops`, async (t) => {
    const h = harness(t, { getRunResult: () => terminal(status, { error: "执行未完成" }) });
    h.poll();
    await h.tick();
    await h.tick(6000);
    assert.deepEqual(h.updates, [{ phase: "failed", text: "执行未完成" }]);
    assert.equal(h.calls.length, 2);
  });
}

test("taking over during an in-flight result prevents pushing it or scheduling another read", async (t) => {
  let deliver;
  const h = harness(t, { getRunResult: () => new Promise((resolve) => { deliver = resolve; }) });
  h.poll();
  await h.tick();
  const readSignal = h.calls.at(-1)[3].signal;
  h.stop();
  assert.equal(readSignal.aborted, true);
  deliver(terminal("completed", { output: "不再推送" }));
  await h.tick(6000);
  assert.deepEqual(h.updates, []);
  assert.equal(h.calls.length, 2);
});

test("an unavailable scoped summary cannot turn a recorded interruption into pending", async (t) => {
  const h = harness(t, { getRunResult: () => terminal("interrupted") });
  h.poll();
  await h.tick();
  assert.deepEqual(h.updates, [{ phase: "failed", text: "" }]);
  assert.equal(h.calls.at(-1)[2].inputRunId, executionId);
});

test("keeps a 401 pending and rejects mismatched run_end IDs", async (t) => {
  let denied = true;
  const h = harness(t, { getRunResult: () => {
    if (denied) throw Object.assign(new Error("unauthorized"), { status: 401 });
    return { ...terminal("completed"), run_id: "previous-run", output: "旧结果" };
  } });
  h.poll();
  await h.tick();
  denied = false;
  await h.tick(5000);
  assert.deepEqual(h.updates, [{ phase: "pending_check" }]);
  assert.ok(h.calls.every(([name]) => ["getRequestEvidence", "getRunResult"].includes(name)));
});

test("ordinary history triggers legacy baseline and slower reads, with fresh questions and text", async (t) => {
  let status = "completed";
  let messages = [previous];
  const h = harness(t, {
    getRequestEvidence: () => [previous],
    getMessages: () => messages,
    getSession: () => ({ status }),
    send: () => ({ ok: true, status: "running" }),
  });
  const task = await sendBotTask(h.client, "session", "新任务", { signal: h.signal });
  assert.deepEqual(h.calls.map(([name]) => name), ["getRequestEvidence", "getMessages", "send"]);
  assert.equal(h.calls.at(-1)[3].legacy, true);
  h.poll(task);
  await h.tick();
  assert.equal(h.calls.length, 3);
  await h.tick();
  await h.tick(3000);
  const reads = h.calls.length;
  await h.tick(4999);
  assert.equal(h.calls.length, reads);
  await h.tick(1);
  assert.equal(h.calls.length, reads + 2);
  await h.tick(5 * 60 * 1000);
  assert.deepEqual(h.updates, [{ phase: "pending_check" }]);
  const input = message("new-input", "user", "新任务");
  status = "waiting_for_input";
  const context = message("runtime-context", "user", "注入的上下文", { kind: "context" });
  messages = [previous, input, context, question];
  await h.tick(5000);
  assert.deepEqual(h.updates.at(-1), { phase: "askuser", toolCallId: "native-question", questions });
  status = "completed";
  messages = [previous, input, context, message("fresh", "assistant", "新结果")];
  await h.tick(3000);
  assert.deepEqual(h.updates.at(-1), { phase: "done", text: "新结果" });
});

test("legacy native answer uses the matching answer record and excludes the previous question's text", async (t) => {
  const answer = { id: "answer", kind: "ask_user_answer", data: { tool_call_id: "native-question" } };
  let messages = [previous, question];
  const h = harness(t, {
    getRequestEvidence: () => ({ nodes: messages }),
    getMessages: () => messages,
    getSession: () => ({ status: "completed" }),
    send: () => ({ ok: true, status: "running" }),
  });
  const task = await sendBotTask(h.client, "session", "继续", {
    signal: h.signal, askuserAnswer: { tool_call_id: "native-question" },
  });
  h.poll(task);
  messages = [...messages, answer];
  await h.tick(3000);
  assert.deepEqual(h.updates, []);
  messages = [...messages, message("fresh", "assistant", "回答后完成")];
  await h.tick(3000);
  assert.deepEqual(h.updates, [{ phase: "done", text: "回答后完成" }]);
});

test("run lookup 404 falls back once and cannot complete using an old execution's messages", async (t) => {
  let messages = [previous];
  const h = harness(t, {
    getRunResult: () => { throw Object.assign(new Error("unsupported"), { status: 404 }); },
    getMessages: () => messages,
    getSession: () => ({ status: "completed" }),
  });
  h.poll();
  await h.tick();
  await h.tick(5 * 60 * 1000);
  assert.deepEqual(h.updates, [{ phase: "pending_check" }]);
  assert.equal(h.calls.filter(([name]) => name === "getRunResult").length, 1);
  messages = [previous, message("input", "user", "新任务", { client_request_id: requestId, input_run_id: executionId }),
    message("fresh", "assistant", "新结果", { input_run_id: executionId })];
  await h.tick(5000);
  assert.deepEqual(h.updates.at(-1), { phase: "done", text: "新结果" });
});
