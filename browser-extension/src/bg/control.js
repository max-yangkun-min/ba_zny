const pausedTabs = new Set();
const running = new Map();

export function setControlPaused(tabIds, paused) {
  for (const id of tabIds) {
    if (paused) {
      pausedTabs.add(Number(id));
      for (const controller of (running.get(Number(id)) || new Map()).values()) controller.abort(new Error("人工接管，停止本地等待；原输入接收结果仍待核对"));
    }
    else pausedTabs.delete(Number(id));
  }
}

export function assertControlAllowed(tabId) {
  if (pausedTabs.has(Number(tabId))) {
    throw Object.assign(new Error("你正在操作网页；请点击「助手继续」后再执行。"), { code: "control_paused" });
  }
}

export async function runWithControl(tabId, action) {
  assertControlAllowed(tabId);
  const controller = new AbortController();
  const pending = Promise.resolve().then(() => { assertControlAllowed(tabId); return action(controller.signal); });
  const active = running.get(tabId) || new Map();
  running.set(tabId, active);
  active.set(pending, controller);
  try { return await pending; }
  finally { active.delete(pending); if (!active.size) running.delete(tabId); }
}

export async function drainControl(tabIds) {
  const pending = tabIds.flatMap((id) => [...(running.get(id) || new Map()).keys()]);
  await Promise.allSettled(pending);
  return pending.length > 0;
}

export async function releaseControl(tabIds) {
  setControlPaused(tabIds, true);
  await drainControl(tabIds);
  setControlPaused(tabIds, false);
}

export function executeScript(options) {
  assertControlAllowed(options.target.tabId);
  return chrome.scripting.executeScript(options);
}

// CDP inputs are trusted DOM events too. Exclude only the expected input during
// this individual dispatch, never all human activity throughout an agent action.
export async function expectAgentInput(tabId, method, params) {
  let expected;
  if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
    expected = { type: "pointerdown", button: { left: 0, middle: 1, right: 2 }[params.button] ?? 0 };
  } else if (method === "Input.dispatchKeyEvent" && ["keyDown", "rawKeyDown"].includes(params.type)) {
    expected = { type: "keydown", key: params.key, code: params.code };
  }
  if (!expected) return async () => {};
  const token = crypto.randomUUID();
  const update = (value) => chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (token, value) => {
      const state = globalThis.__bladeHumanControl;
      if (!state) return;
      if (value) state.expected.set(token, { ...value, expires: Date.now() + 1000 });
      else state.expected.delete(token);
    },
    args: [token, value],
  });
  await update(expected);
  return () => update(null).catch(() => {});
}
