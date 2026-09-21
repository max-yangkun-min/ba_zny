// Runs in the isolated world in every frame, including cross-origin frames.
(() => {
  if (globalThis.__bladeHumanControl) return;
  const state = globalThis.__bladeHumanControl = { expected: new Map(), attached: false, paused: false };
  const onInput = (event) => {
    if (!state.attached || !event.isTrusted) return;
    if (event.composedPath().some((node) => /^(blade-bot-|pi-stop-)/.test(node?.id || ""))) return;
    for (const [token, expected] of state.expected) {
      if (expected.expires < Date.now()) { state.expected.delete(token); continue; }
      if (expected.type !== event.type) continue;
      const matches = event.type === "pointerdown" ? expected.button === event.button
        : (!expected.key || expected.key === event.key) && (!expected.code || expected.code === event.code);
      if (matches) { state.expected.delete(token); return; }
    }
    if (state.paused) return;
    state.paused = true;
    chrome.runtime.sendMessage({ type: "HUMAN_TAKEOVER", occurred_at: Date.now() })
      .then((response) => { if (!response?.paused) state.paused = false; })
      .catch(() => { state.paused = false; });
  };
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    window.addEventListener(type, onInput, { capture: true, passive: true });
  }
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "BROWSER_CONTROL_STATE") {
      state.attached = Boolean(message.attached);
      state.paused = Boolean(message.paused);
    }
  });
  // Frames can appear or navigate after the top-level page has connected.
  chrome.runtime.sendMessage({ type: "bot:syncState" }).catch(() => {});
})();
