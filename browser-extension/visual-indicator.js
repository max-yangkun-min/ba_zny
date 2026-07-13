(function(){
  let glowBorder = null;
  let stopContainer = null;
  let cursor = null;
  let cursorStyled = null;
  let isActive = false;
  let isStatic = false;
  let staticPill = null;
  let intentBubble = null;
  let intentText = null;
  let intentTimer = null;
  let controlLayerHidden = false;
  let lastX = null, lastY = null;
  let activeMove = null;
  let isDragging = false;

  function sanitizeIntent(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    const redacted = text.replace(/[A-Za-z]:\\(?:[^\\\s]+\\){1,}/g, "[path]\\")
      .replace(/\/(?:Users|home|root)\/[^\s]+/g, "[path]");
    return redacted.length > 80 ? redacted.slice(0, 77) + "..." : redacted;
  }

  function ensureIntentBubble() {
    if (intentBubble) return intentBubble;
    intentBubble = document.createElement("div");
    intentBubble.id = "pi-agent-intent-bubble";
    intentBubble.setAttribute("aria-hidden", "true");
    intentBubble.style.cssText = `
      position:fixed;top:0;left:0;pointer-events:none;z-index:2147483646;
      max-width:220px;padding:6px 10px;border-radius:8px;
      background:linear-gradient(135deg,rgba(31,41,55,0.92),rgba(49,46,129,0.88));
      color:#fff;font-size:12px;line-height:1.35;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      border:1px solid rgba(129,140,248,0.36);
      box-shadow:0 8px 22px rgba(15,23,42,0.24),0 0 0 1px rgba(255,255,255,0.06) inset;
      transform:translate3d(24px,24px,0);transition:transform 160ms ease,opacity 160ms ease;
      opacity:0.9;white-space:normal;overflow:hidden;display:none;
    `;
    intentText = document.createElement("span");
    intentBubble.appendChild(intentText);
    document.body.appendChild(intentBubble);
    return intentBubble;
  }

  function positionIntentBubble(moving = false) {
    if (!intentBubble || intentBubble.style.display === "none") return;
    const x = Number.isFinite(lastX) ? lastX : Math.round(window.innerWidth / 2);
    const y = Number.isFinite(lastY) ? lastY : Math.round(window.innerHeight / 2);
    const rect = intentBubble.getBoundingClientRect();
    let dx = 16, dy = 18;
    if (x + dx + rect.width > window.innerWidth - 8) dx = -rect.width - 12;
    if (y + dy + rect.height > window.innerHeight - 8) dy = -rect.height - 10;
    intentBubble.style.opacity = moving ? "0.78" : "0.9";
    intentBubble.style.transform = `translate3d(${Math.max(8, x + dx)}px, ${Math.max(8, y + dy)}px, 0)`;
  }

  function setIntent(text, state = "normal") {
    const value = sanitizeIntent(text);
    if (!value) return clearIntent();
    const bubble = ensureIntentBubble();
    intentText.textContent = value;
    bubble.style.border = state === "error" ? "1px solid rgba(248,113,113,0.82)" : "1px solid rgba(129,140,248,0.36)";
    bubble.style.display = controlLayerHidden ? "none" : "";
    positionIntentBubble(false);
    if (intentTimer) clearTimeout(intentTimer);
    intentTimer = setTimeout(() => clearIntent(), 90000);
  }

  function clearIntent() {
    if (intentTimer) { clearTimeout(intentTimer); intentTimer = null; }
    if (intentBubble) intentBubble.style.display = "none";
  }

  function hideAllControlLayer() {
    controlLayerHidden = true;
    [glowBorder, stopContainer, cursor, staticPill, intentBubble].forEach((node) => {
      if (node) node.style.display = "none";
    });
  }

  function showAllControlLayer() {
    controlLayerHidden = false;
    if (isActive) {
      if (glowBorder) glowBorder.style.display = "";
      if (stopContainer) stopContainer.style.display = "";
      if (cursor) cursor.style.display = "";
    }
    if (isStatic && staticPill) staticPill.style.display = "";
    if (intentBubble && intentText?.textContent) {
      intentBubble.style.display = "";
      positionIntentBubble(false);
    }
  }

  function createCursor(x, y) {
    const container = document.createElement("div");
    container.id = "pi-phantom-cursor";
    container.setAttribute("aria-hidden", "true");
    container.style.cssText = `
      position: fixed; top: 0; left: 0; pointer-events: none;
      z-index: 2147483646;
      transform: translate3d(${x}px, ${y}px, 0);
      transition: transform 180ms cubic-bezier(0.2, 0, 0, 1);
      will-change: transform;
    `;
    const svgNS = "http://www.w3.org/2000/svg";
    function makePath(attrs) {
      const p = document.createElementNS(svgNS, "path");
      p.setAttribute("d", "M0 0 L0 18 L4.5 14 L7.5 21.5 L11 20 L8 13 L14 13 Z");
      for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
      return p;
    }
    function makeSvg(id, stroke, fill, extra) {
      const svg = document.createElementNS(svgNS, "svg");
      svg.id = id;
      svg.setAttribute("width", "20");
      svg.setAttribute("height", "26");
      svg.setAttribute("viewBox", "0 0 20 26");
      svg.style.cssText = `position:absolute;top:0;left:0;overflow:visible;${extra}`;
      svg.appendChild(makePath({stroke, "stroke-width":"3", "stroke-linejoin":"round", fill: stroke}));
      svg.appendChild(makePath({fill}));
      return svg;
    }
    const plain = makeSvg("pi-cursor-plain", "white", "#111", "");
    const styled = makeSvg("pi-cursor-styled", "#4F46E5", "#EEF2FF",
      "filter: drop-shadow(0 0 4px rgba(79,70,229,0.9)) drop-shadow(0 0 10px rgba(79,70,229,0.45));");
    container.appendChild(plain);
    container.appendChild(styled);
    return { container, styled };
  }

  function moveCursor(x, y) {
    if (!isActive) return Promise.resolve();
    const fromX = lastX;
    const fromY = lastY;
    lastX = x; lastY = y;
    if (!cursor) {
      const { container, styled } = createCursor(x, y);
      cursor = container;
      cursorStyled = styled;
      document.body.appendChild(cursor);
      return Promise.resolve();
    }
    if (activeMove) activeMove();
    const hasPreviousPosition = Number.isFinite(fromX) && Number.isFinite(fromY);
    const distance = hasPreviousPosition ? Math.hypot(x - fromX, y - fromY) : 0;
    const duration = isDragging
      ? Math.max(28, Math.min(90, 24 + distance * 0.12))
      : Math.max(120, Math.min(650, 120 + distance * 0.45));
    cursor.style.display = "";
    cursor.style.transition = `transform ${Math.round(duration)}ms cubic-bezier(0.22, 1, 0.36, 1)`;
    cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    positionIntentBubble(true);
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      activeMove = finish;
      cursor.addEventListener("transitionend", finish, { once: true });
      setTimeout(finish, duration + 80);
    }).finally(() => {
      if (activeMove) activeMove = null;
      positionIntentBubble(false);
    });
  }

  function setCursorDragging(value) {
    isDragging = Boolean(value);
    if (!cursor) return;
    cursor.style.transformOrigin = "3px 3px";
    cursor.style.filter = isDragging
      ? "drop-shadow(0 0 7px rgba(79,70,229,0.85))"
      : "";
    cursor.style.opacity = isDragging ? "0.96" : "";
    const svg = cursor.querySelector("#pi-cursor-styled");
    if (svg) {
      svg.style.transform = isDragging ? "scale(0.88) rotate(-6deg)" : "";
      svg.style.transition = "transform 90ms ease";
    }
    positionIntentBubble(isDragging);
  }

  function removeCursor() {
    if (cursor && cursor.parentNode) cursor.parentNode.removeChild(cursor);
    cursor = null; cursorStyled = null;
  }

  function showGlow() {
    if (!document.getElementById("pi-agent-animation-styles")) {
      const s = document.createElement("style");
      s.id = "pi-agent-animation-styles";
      s.textContent = `
        @keyframes pi-pulse { 0%,100%{opacity:0.6} 50%{opacity:1} }
        #pi-agent-glow-inner { animation: pi-pulse 2s ease-in-out infinite; }
      `;
      document.head.appendChild(s);
    }
    if (glowBorder) { glowBorder.style.display = ""; }
    else {
      glowBorder = document.createElement("div");
      glowBorder.id = "pi-agent-glow-border";
      glowBorder.style.cssText = `
        position:fixed;top:0;left:0;right:0;bottom:0;pointer-events:none;
        z-index:2147483646;opacity:0;transition:opacity 0.3s ease-in-out;
      `;
      const inner = document.createElement("div");
      inner.id = "pi-agent-glow-inner";
      inner.style.cssText = `
        position:absolute;inset:0;will-change:opacity;
        box-shadow:inset 0 0 15px rgba(79,70,229,0.7),inset 0 0 25px rgba(79,70,229,0.5),inset 0 0 35px rgba(79,70,229,0.2);
      `;
      glowBorder.appendChild(inner);
      document.body.appendChild(glowBorder);
    }
    requestAnimationFrame(() => { if (glowBorder) glowBorder.style.opacity = "1"; });
  }

  function hideGlow() {
    if (isActive || isStatic) return;
    if (glowBorder) {
      glowBorder.style.opacity = "0";
      setTimeout(() => {
        if (!isActive && !isStatic && glowBorder && glowBorder.parentNode) {
          glowBorder.parentNode.removeChild(glowBorder);
          glowBorder = null;
        }
      }, 300);
    }
  }

  function showStopButton() {
    if (stopContainer) { stopContainer.style.display = ""; return; }
    stopContainer = document.createElement("div");
    stopContainer.id = "pi-stop-container";
    stopContainer.style.cssText = `
      position:fixed;bottom:16px;left:50%;transform:translateX(-50%);
      display:flex;justify-content:center;align-items:center;
      pointer-events:none;z-index:2147483647;
    `;
    const btn = document.createElement("button");
    btn.id = "pi-stop-button";
    btn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 256 256" fill="currentColor" style="margin-right:8px;vertical-align:middle;">
        <path d="M128,20A108,108,0,1,0,236,128,108.12,108.12,0,0,0,128,20Zm0,192a84,84,0,1,1,84-84A84.09,84.09,0,0,1,128,212Zm40-112v56a12,12,0,0,1-12,12H100a12,12,0,0,1-12-12V100a12,12,0,0,1,12-12h56A12,12,0,0,1,168,100Z"/>
      </svg>
      <span style="vertical-align:middle;">停止智能体控制</span>
    `;
    btn.style.cssText = `
      position:relative;padding:12px 16px;background:#EEF2FF;color:#1E1B4B;
      border:0.5px solid rgba(79,70,229,0.4);border-radius:12px;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      font-size:14px;font-weight:600;cursor:pointer;display:inline-flex;
      align-items:center;justify-content:center;
      box-shadow:0 40px 80px rgba(79,70,229,0.24),0 4px 14px rgba(79,70,229,0.24);
      transition:all 0.3s cubic-bezier(0.4,0,0.2,1);
      user-select:none;pointer-events:auto;white-space:nowrap;
    `;
    btn.addEventListener("click", async () => {
      try { await chrome.runtime.sendMessage({ type: "STOP_AGENT" }); } catch(e) {}
    });
    stopContainer.appendChild(btn);
    document.body.appendChild(stopContainer);
  }

  function showStaticPill() {
    isStatic = true;
    showGlow();
    if (staticPill) { staticPill.style.display = ""; return; }
    staticPill = document.createElement("div");
    staticPill.id = "pi-static-pill";
    staticPill.style.cssText = `
      position:fixed;bottom:16px;left:50%;transform:translateX(-50%);
      display:inline-flex;align-items:center;padding:8px 16px;
      background:#EEF2FF;border:0.5px solid rgba(79,70,229,0.3);
      border-radius:14px;box-shadow:0 40px 80px rgba(0,0,0,0.15);
      z-index:2147483647;pointer-events:none;white-space:nowrap;user-select:none;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      font-size:14px;color:#1E1B4B;
    `;
    staticPill.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" style="margin-right:8px;">
        <circle cx="8" cy="8" r="6" fill="#4F46E5"/>
        <circle cx="8" cy="8" r="3" fill="#EEF2FF"/>
      </svg>
      <span>Blade 智能体已连接此页面</span>
    `;
    document.body.appendChild(staticPill);
  }

  function hideStaticPill() {
    isStatic = false;
    if (staticPill && staticPill.parentNode) {
      staticPill.parentNode.removeChild(staticPill);
      staticPill = null;
    }
    hideGlow();
  }

  function activate() {
    isActive = true;
    showGlow();
    showStopButton();
    if (!cursor) moveCursor(lastX ?? Math.round(window.innerWidth / 2), lastY ?? Math.round(window.innerHeight / 2));
    if (cursorStyled) cursorStyled.style.display = "";
  }

  function deactivate() {
    isActive = false;
    clearIntent();
    hideGlow();
    if (stopContainer && stopContainer.parentNode) {
      stopContainer.parentNode.removeChild(stopContainer);
      stopContainer = null;
    }
    setTimeout(() => { if (!isActive) removeCursor(); }, 300);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "SHOW_AGENT_INDICATORS") { activate(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_AGENT_INDICATORS") { deactivate(); sendResponse({ success: true }); }
    else if (msg.type === "UPDATE_PHANTOM_CURSOR") {
      moveCursor(msg.x, msg.y).then(() => sendResponse({ success: true }));
      return true;
    }
    else if (msg.type === "SET_CURSOR_DRAGGING") { setCursorDragging(msg.dragging); sendResponse({ success: true }); }
    else if (msg.type === "SET_AGENT_INTENT") { setIntent(msg.text, msg.state); sendResponse({ success: true }); }
    else if (msg.type === "CLEAR_AGENT_INTENT") { clearIntent(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_CONTROL_LAYER") { hideAllControlLayer(); sendResponse({ success: true }); }
    else if (msg.type === "SHOW_CONTROL_LAYER") { showAllControlLayer(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_FOR_TOOL_USE") {
      if (stopContainer) stopContainer.style.display = "none";
      sendResponse({ success: true });
    }
    else if (msg.type === "SHOW_AFTER_TOOL_USE") {
      if (isActive && stopContainer) stopContainer.style.display = "";
      sendResponse({ success: true });
    }
    else if (msg.type === "SHOW_STATIC_INDICATOR") { showStaticPill(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_STATIC_INDICATOR") { hideStaticPill(); sendResponse({ success: true }); }
  });

  window.addEventListener("beforeunload", () => { deactivate(); hideStaticPill(); removeCursor(); });
})();
