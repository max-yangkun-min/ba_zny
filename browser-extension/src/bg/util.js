
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(condition, { timeout = 3000, poll = 100, now = Date.now } = {}) {
  const start = now();
  for (;;) {
    let result;
    try {
      result = await condition();
    } catch {
      result = false;
    }
    if (result) return result;
    if (now() - start >= timeout) return null;
    await sleep(poll);
  }
}

export async function withTimeout(promise, ms, { onTimeout, timeoutError } = {}) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(async () => {
      try {
        await onTimeout?.();
      } catch {}
      reject(timeoutError || new Error("command_timeout"));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function parseFrameRef(refId) {
  const match = /^frame_(\d+):(ref_\d+)$/.exec(refId || "");
  if (!match) return { refId, target: {} };
  return { refId: match[2], target: { frameIds: [Number(match[1])] } };
}

export function isControllableUrl(url) {
  if (!url) return false;
  const lower = String(url).toLowerCase();
  return !(
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("file://") ||
    lower.startsWith("devtools://")
  );
}

export function isWaitingForFinalUrl(url) {
  return !url || String(url).toLowerCase() === "about:blank";
}
