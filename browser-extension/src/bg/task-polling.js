const POLL_MS = 1500;
const LEGACY_POLL_MS = 3000;
const RETRY_MS = 5000;
const NO_PROGRESS_MS = 5 * 60 * 1000;

const terminalStatuses = new Set(["completed", "failed", "interrupted"]);

function isRequestEvidence(value, requestId) {
  return value?.requestId === requestId && (
    value.status === "consumed"
      ? typeof value.executionId === "string" && Boolean(value.executionId.trim())
      : ["not_found", "unknown"].includes(value.status) && value.executionId === undefined
  );
}

function messageEntries(value) {
  const entries = Array.isArray(value) ? value : value?.items ?? value?.turns ?? value?.messages;
  if (!Array.isArray(entries)) throw new Error("Invalid session messages");
  return entries;
}

const entryId = (entry) => entry.id ?? entry.turn_id;
const messageOf = (entry) => entry.message ?? entry;
const isMessage = (entry) => !entry.kind || entry.kind === "message";

function messageText(message) {
  const content = message.blocks ?? message.content;
  return (typeof content === "string" ? content : (Array.isArray(content) ? content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? block.content ?? "")
    .join("\n")).trim();
}

function latestAssistantText(entries) {
  for (const entry of entries.slice().reverse()) {
    const message = messageOf(entry);
    if (isMessage(entry) && message.role === "assistant") {
      const text = messageText(message);
      if (text) return text;
    }
  }
  return "";
}

function pendingQuestion(entries) {
  const answered = new Set();
  for (const entry of entries.slice().reverse()) {
    const message = messageOf(entry);
    if (entry.kind === "ask_user_answer") answered.add(entry.data?.tool_call_id);
    if (message.role === "tool") answered.add(message.tool_call_id);
    if (!isMessage(entry) || message.role !== "assistant") continue;
    for (const call of (message.tool_calls ?? []).slice().reverse()) {
      const name = call.function?.name ?? call.tool_name;
      if (!call.id || answered.has(call.id) || name?.split(":").at(-1) !== "AskUserQuestion") continue;
      try {
        const { questions } = JSON.parse(call.function?.arguments ?? call.arguments);
        if (Array.isArray(questions) && questions.length) return { toolCallId: call.id, questions };
      } catch {}
    }
  }
  return null;
}

const forRun = (entries, executionId) => entries.filter((entry) =>
  entry.input_run_id === executionId || entry.run_id === executionId);
const isInput = (entry) => entry.kind === "ask_user_answer" || (isMessage(entry) && messageOf(entry).role === "user");
const matchesRequest = (entry, requestId) => (entry?.client_request_id ?? entry?.message?.client_request_id) === requestId;

async function readWithTimeout(signal, read) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await read(controller.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export async function sendBotTask(client, sessionId, message, options) {
  const requestId = crypto.randomUUID();
  const signal = options.signal;
  const evidence = await readWithTimeout(signal, (signal) =>
    client.sessions.getRequestEvidence(sessionId, requestId, { signal })).catch(() => undefined);

  // Older gateways return their ordinary history view and accept input via the
  // original extension endpoint. Take the baseline before submitting to them.
  const legacySend = Array.isArray(evidence) || Array.isArray(evidence?.nodes);
  const legacyRead = evidence !== undefined && !isRequestEvidence(evidence, requestId);
  let baseline = null;
  let baselineTail;
  if (legacyRead) {
    const entries = await readWithTimeout(signal, (signal) =>
      client.sessions.getMessages(sessionId, { signal })).then(messageEntries).catch(() => null);
    if (entries) {
      baseline = new Set(entries.map(entryId).filter(Boolean));
      baselineTail = entryId(entries.filter((entry) => isMessage(entry) && entryId(entry)).at(-1) ?? {});
    }
  }
  signal.throwIfAborted();
  const receipt = await client.chat.send(sessionId, message, { ...options, requestId, legacy: legacySend });
  return {
    receipt, legacyRead, baseline, baselineTail, message, resumeBrowser: options.resumeBrowser,
    answeredToolCallId: options.askuserAnswer?.tool_call_id,
  };
}

function legacyEntries(entries, task, executionId) {
  const fresh = task.baseline
    ? entries.filter((entry) => entryId(entry) && !task.baseline.has(entryId(entry)))
    : entries;
  const inputs = fresh.filter(isInput);
  const input = inputs.at(-1);
  const requestId = task.receipt?.requestId;
  if (requestId && matchesRequest(input, requestId)) {
    const tail = fresh.slice(fresh.indexOf(input));
    return executionId ? forRun(tail, executionId) : tail;
  }
  if (!task.baseline || requestId) return [];
  if (task.resumeBrowser) {
    const anchor = task.baselineTail ? entries.findIndex((entry) => entryId(entry) === task.baselineTail) : -1;
    if (input || (task.baselineTail && anchor < 0)) return [];
    return entries.slice(anchor + 1).filter((entry) => entryId(entry) && !task.baseline.has(entryId(entry)));
  }
  const first = inputs[0];
  if (task.answeredToolCallId) {
    if (first?.kind !== "ask_user_answer" || first.data?.tool_call_id !== task.answeredToolCallId) return [];
    // Some old deployments persist both the native answer and its display text.
    if (inputs.length === 1) return fresh.slice(fresh.indexOf(first));
  }
  if (inputs.length !== (task.answeredToolCallId ? 2 : 1) ||
      messageOf(input).role !== "user" || messageText(messageOf(input)) !== task.message) return [];
  return fresh.slice(fresh.indexOf(input));
}

export function pollBotTask(client, sessionId, task, { signal, publish, onEnd }) {
  let executionId = task.receipt?.executionId;
  let waitingQuestion;
  let legacy = task.legacyRead;
  let deadline = Date.now() + NO_PROGRESS_MS;
  let lastProgress;
  let pendingCheck = false;
  let timer;
  const clearTimer = () => clearTimeout(timer);
  const finish = () => {
    signal.removeEventListener("abort", clearTimer);
    onEnd();
  };
  signal.addEventListener("abort", clearTimer, { once: true });

  async function readLegacy(readSignal) {
    readSignal.throwIfAborted();
    const entries = messageEntries(await client.sessions.getMessages(sessionId, { signal: readSignal }));
    const runEntries = legacyEntries(entries, task, executionId);
    readSignal.throwIfAborted();
    const { status } = await client.sessions.getSession(sessionId, { signal: readSignal });
    const text = latestAssistantText(runEntries);
    const question = status === "waiting_for_input" ? pendingQuestion(runEntries) : null;
    return {
      status, text, question, progress: entryId(runEntries.at(-1) ?? {}),
      terminal: Boolean(text) && terminalStatuses.has(status),
    };
  }

  async function read(readSignal) {
    if (legacy) return readLegacy(readSignal);
    if (!executionId) {
      const requestId = task.receipt?.requestId;
      if (!requestId) return {};
      const evidence = await client.sessions.getRequestEvidence(sessionId, requestId, { signal: readSignal });
      if (!isRequestEvidence(evidence, requestId)) {
        legacy = true;
        return readLegacy(readSignal);
      }
      if (evidence.status !== "consumed") return {};
      executionId = evidence.executionId;
    }

    readSignal.throwIfAborted();
    const result = await client.sessions.getRunResult(sessionId, executionId, { signal: readSignal }).catch((error) => {
      if (error.status !== 404) throw error;
      legacy = true;
    });
    if (legacy) return readLegacy(readSignal);
    if (result === null) return { progress: executionId };
    const { kind, run_id, status } = result ?? {};
    if (kind !== "run_end" || run_id !== executionId || !(terminalStatuses.has(status) || status === "waiting_for_input")) {
      throw new Error("Invalid run result");
    }
    if (status === "waiting_for_input" && waitingQuestion) {
      readSignal.throwIfAborted();
      const { toolCallId } = waitingQuestion;
      const entries = messageEntries(await client.sessions.getMessages(sessionId, { toolCallId, signal: readSignal }));
      // The query can also return related answers from the same run, and old
      // gateways may ignore the filter. Follow only this question's answer.
      const answer = entries.find((entry) =>
        entry.kind === "ask_user_answer" && entry.data?.tool_call_id === toolCallId &&
        typeof entry.run_id === "string" && entry.run_id.trim() && entry.run_id !== executionId);
      if (answer) {
        executionId = answer.run_id;
        waitingQuestion = null;
        return { answeredToolCallId: toolCallId, progress: executionId };
      }
      return { status, question: waitingQuestion, progress: executionId };
    }
    let text = (status === "completed" ? result.output : result.error)?.trim();
    let question;
    if (status === "waiting_for_input" || !text) {
      readSignal.throwIfAborted();
      const scoped = await client.sessions.getMessages(sessionId, { inputRunId: executionId, signal: readSignal })
        .then((entries) => forRun(messageEntries(entries), executionId))
        .catch((error) => {
          if (status === "waiting_for_input") throw error;
          // The stored outcome remains authoritative if its summary cannot be loaded.
          return [];
        });
      if (status === "waiting_for_input") question = waitingQuestion = pendingQuestion(scoped);
      else text = latestAssistantText(scoped);
    }
    return { status, text, question, terminal: terminalStatuses.has(status), progress: executionId };
  }

  async function tick() {
    if (signal.aborted) return;
    let readFailed = false;
    let progressed = false;
    try {
      const { status, text, question, terminal, progress, answeredToolCallId } = await readWithTimeout(signal, read);
      if (signal.aborted) return;
      if (terminal) {
        await publish({ phase: status === "completed" ? "done" : "failed", text });
        finish();
        return;
      }
      if (question) await publish({ phase: "askuser", ...question });
      if (answeredToolCallId) await publish({ phase: "answer_accepted", toolCallId: answeredToolCallId });
      const marker = `${status ?? ""}:${progress ?? ""}:${question?.toolCallId ?? ""}`;
      progressed = marker !== lastProgress;
      lastProgress = marker;
      if (question || (progressed && progress)) {
        deadline = Date.now() + NO_PROGRESS_MS;
      }
      if (question || answeredToolCallId) pendingCheck = false;
    } catch {
      readFailed = true;
    }
    if (signal.aborted) return;
    if (!pendingCheck && (readFailed || Date.now() >= deadline)) {
      pendingCheck = true;
      await publish({ phase: "pending_check" });
    }
    if (!signal.aborted) {
      const delay = pendingCheck || (legacy && !progressed) ? RETRY_MS : legacy ? LEGACY_POLL_MS : POLL_MS;
      timer = setTimeout(tick, delay);
    }
  }

  // Let the send response reach the content script before delivering any question/result.
  timer = setTimeout(tick, legacy ? LEGACY_POLL_MS : POLL_MS);
}
