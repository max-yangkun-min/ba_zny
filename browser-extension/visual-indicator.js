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
  let botMiniDock = null;
  let botPanel = null;
  let botPanelInput = null;
  let botRobot = null;
  let botRobotBody = null;
  let botRobotBubble = null;
  let botRobotBubbleText = null;
  let botRobotBubbleTail = null;
  let botRobotHead = null;
  let botRobotBubbleTimer = null;
  let botAgentActive = false;
  let botPanelBeforeWork = false;
  let botTaskResultText = "";        // summary shown in the panel's post-task result card
  let botTaskResultFailed = false;   // whether the last task ended in failure/interruption
  let botExpanded = false;
  let botUserCollapsed = false;
  let botGreeted = false;
  let botRobotDragging = false;
  let botRobotMoved = false;
  let botRobotDragOffset = { x: 0, y: 0 };
  let botAskUser = null;                 // in-page confirm/clarify card (AskUserQuestion)
  let botAskUserPending = null;          // { toolCallId, questions } currently awaiting a reply
  let botAskUserSelections = new Map();  // qIdx -> Set(optIdx)
  let botAskUserCustom = new Map();      // qIdx -> custom text
  let botAskUserUsingCustom = new Set(); // qIdx using the "其他" input
  let botAskUserAnsweredId = "";         // last answered toolCallId, to ignore stale re-relays
  let botMiniDockState = {
    hasAuth: false,
    connectable: false,
    connected: false,
    connecting: false,
  };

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
    if (botMiniDock) botMiniDock.style.display = "none";
    if (botPanel) botPanel.style.display = "none";
    if (botRobot) botRobot.style.display = "none";
    if (botAskUser) botAskUser.style.display = "none";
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
    if (botMiniDockState.hasAuth && botMiniDockState.connectable) {
      if (botMiniDockState.connected) {
        showBotRobot();
        if (botExpanded && !botUserCollapsed) {
          if (botPanel) botPanel.style.display = "flex";
        }
      } else {
        showBotMiniDock();
      }
    }
    // Restore a still-pending confirm bubble after the page read / screenshot finishes.
    if (botAskUserPending && botAskUser) botAskUser.style.display = "flex";
  }

  // 工具执行（CDP 合成点击/拖拽）期间，让所有 Blade 覆盖层对命中测试透明，使点击穿透到
  // 其下方的真实网页控件——与停止按钮"工具执行时避免误触"同理，但用 pointer-events:none 而非
  // display:none，桌宠/意图气泡保持可见、不闪烁。elementFromPoint 与 CDP hit-test 都会跳过
  // pointer-events:none 的元素，故合成事件自动落到底层控件，无需在坐标守卫里枚举覆盖层 ID。
  function ensureToolUsePassthroughStyles() {
    if (document.getElementById("blade-tool-use-passthrough-styles")) return;
    const s = document.createElement("style");
    s.id = "blade-tool-use-passthrough-styles";
    s.textContent = `
      html[data-blade-tool-use] #pi-stop-container,
      html[data-blade-tool-use] #pi-phantom-cursor,
      html[data-blade-tool-use] #pi-agent-intent-bubble,
      html[data-blade-tool-use] #pi-agent-glow-border,
      html[data-blade-tool-use] #pi-static-pill,
      html[data-blade-tool-use] #blade-bot-robot,
      html[data-blade-tool-use] #blade-bot-robot *,
      html[data-blade-tool-use] #blade-bot-console-panel,
      html[data-blade-tool-use] #blade-bot-console-panel *,
      html[data-blade-tool-use] #blade-bot-mini-dock,
      html[data-blade-tool-use] #blade-bot-mini-dock *,
      html[data-blade-tool-use] #blade-bot-askuser,
      html[data-blade-tool-use] #blade-bot-askuser * {
        pointer-events: none !important;
      }
    `;
    document.head.appendChild(s);
  }

  function setToolUsePassthrough(enabled) {
    if (enabled) {
      ensureToolUsePassthroughStyles();
      document.documentElement.setAttribute("data-blade-tool-use", "1");
    } else {
      document.documentElement.removeAttribute("data-blade-tool-use");
    }
  }

  function ensureBotOverlayStyles() {
    if (document.getElementById("blade-bot-overlay-styles")) return;
    const s = document.createElement("style");
    s.id = "blade-bot-overlay-styles";
    s.textContent = `
      @keyframes bot-float { 0%,100%{ transform: translateY(0); } 50%{ transform: translateY(-3px); } }
      @keyframes bot-glow { 0%,100%{ opacity:.6; } 50%{ opacity:1; } }
      @keyframes bot-pulse { 0%,100%{ opacity: .5; } 50%{ opacity: 1; } }
      @keyframes bot-rise { from { transform: translateY(6px); opacity:0; } to { transform: translateY(0); opacity:1; } }
      @keyframes bot-blink { 0%,92%,100%{ transform: scaleY(1); } 96%{ transform: scaleY(.14); } }
      @keyframes bot-hpulse { 0%,100%{ box-shadow: 0 0 0 0 rgba(79,70,229,.32); } 50%{ box-shadow: 0 0 0 6px rgba(79,70,229,0); } }
      #blade-bot-mini-dock .blade-bot-mini-text { max-width:0; opacity:0; margin-right:0; overflow:hidden; white-space:nowrap; transition:max-width .3s cubic-bezier(0.22,1,0.36,1), opacity .2s ease, margin-right .3s ease; }
      #blade-bot-mini-dock[data-peek="true"] .blade-bot-mini-text { max-width:150px; opacity:1; margin-right:9px; }
      @media (prefers-reduced-motion: reduce) {
        #blade-bot-mini-dock, #blade-bot-mini-dock *, #blade-bot-console-panel, #blade-bot-console-panel *,
        #blade-bot-robot, #blade-bot-robot * { animation:none !important; transition:none !important; }
      }
    `;
    document.head.appendChild(s);
  }

  function ensureBotRobot() {
    if (botRobot) return botRobot;
    ensureBotOverlayStyles();
    botRobot = document.createElement("div");
    botRobot.id = "blade-bot-robot";
    botRobot.setAttribute("aria-label", "Blade 助手");
    botRobot.style.cssText = `
      position:fixed;z-index:2147483645;right:26px;bottom:30px;display:none;
      pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
    `;
    botRobot.innerHTML = `
      <div class="blade-bot-robot-body" style="position:relative;pointer-events:auto;cursor:grab;animation:bot-float 3.6s ease-in-out infinite;">
        <div class="blade-bot-robot-bubble" style="position:absolute;top:50%;right:100%;margin-right:11px;margin-left:0;transform:translateY(-50%);width:max-content;max-width:220px;padding:9px 11px;border-radius:13px;background:#F2F3FF;border:1px solid #C7CCF5;color:#3730A3;box-shadow:0 10px 26px rgba(15,23,42,0.16);display:none;animation:bot-rise .22s ease;">
          <span class="blade-bot-robot-bubble-text" style="font-size:12.5px;line-height:1.45;white-space:normal;text-align:left;"></span>
          <span class="blade-bot-robot-bubble-tail" style="position:absolute;top:50%;right:-5px;left:auto;width:10px;height:10px;transform:translateY(-50%) rotate(45deg);background:#F2F3FF;border:1px solid #C7CCF5;border-bottom:0;border-left:0;"></span>
        </div>
        <span style="position:absolute;left:50%;top:-9px;width:2px;height:9px;margin-left:-1px;background:#c3c7d6;"></span>
        <span class="blade-bot-robot-antenna" style="position:absolute;left:50%;top:-13px;width:6px;height:6px;margin-left:-3px;border-radius:50%;background:#4f46e5;box-shadow:0 0 6px rgba(79,70,229,.7);animation:bot-pulse 1.2s ease-in-out infinite;"></span>
        <div class="blade-bot-robot-head" style="position:relative;width:42px;height:34px;border-radius:12px;background:linear-gradient(160deg,#ffffff,#eef1fb);border:1px solid #dfe3f2;box-shadow:0 8px 20px rgba(49,46,129,.24),inset 0 1px 2px #fff;transition:transform .12s ease;">
          <span style="position:absolute;left:-3px;top:50%;width:4px;height:9px;margin-top:-4.5px;border-radius:2px;background:#d4d8e6;"></span>
          <span style="position:absolute;right:-3px;top:50%;width:4px;height:9px;margin-top:-4.5px;border-radius:2px;background:#d4d8e6;"></span>
          <div style="position:absolute;inset:6px 6px 7px;border-radius:8px;background:#1E1B4B;display:flex;align-items:center;justify-content:center;gap:5px;box-shadow:inset 0 1px 3px rgba(0,0,0,.4);">
            <span style="width:6px;height:6px;border-radius:50%;background:#EEF2FF;box-shadow:0 0 5px rgba(129,140,248,.9);animation:bot-blink 4.6s ease-in-out infinite;"></span>
            <span style="width:6px;height:6px;border-radius:50%;background:#EEF2FF;box-shadow:0 0 5px rgba(129,140,248,.9);animation:bot-blink 4.6s ease-in-out infinite;"></span>
          </div>
        </div>
      </div>
    `;
    botRobotBody = botRobot.querySelector(".blade-bot-robot-body");
    botRobotBubble = botRobot.querySelector(".blade-bot-robot-bubble");
    botRobotBubbleText = botRobot.querySelector(".blade-bot-robot-bubble-text");
    botRobotBubbleTail = botRobot.querySelector(".blade-bot-robot-bubble-tail");
    botRobotHead = botRobot.querySelector(".blade-bot-robot-head");
    botRobotBody.addEventListener("mousedown", onBotRobotDown);
    botRobotBody.addEventListener("click", onBotRobotClick);
    document.body.appendChild(botRobot);
    return botRobot;
  }

  function onBotRobotDown(e) {
    e.preventDefault();
    botRobotDragging = true;
    botRobotMoved = false;
    const rect = botRobot.getBoundingClientRect();
    botRobotDragOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (botRobotBody) botRobotBody.style.cursor = "grabbing";
    window.addEventListener("mousemove", onBotRobotMove);
    window.addEventListener("mouseup", onBotRobotUp, { once: true });
  }

  function onBotRobotMove(e) {
    if (!botRobotDragging || !botRobot) return;
    botRobotMoved = true;
    const w = botRobot.offsetWidth || 44;
    const h = botRobot.offsetHeight || 56;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, e.clientX - botRobotDragOffset.x));
    const top = Math.max(54, Math.min(window.innerHeight - h - 8, e.clientY - botRobotDragOffset.y));
    botRobot.style.right = "auto";
    botRobot.style.bottom = "auto";
    botRobot.style.left = `${Math.round(left)}px`;
    botRobot.style.top = `${Math.round(top)}px`;
  }

  function onBotRobotUp() {
    botRobotDragging = false;
    window.removeEventListener("mousemove", onBotRobotMove);
    if (botRobotBody) botRobotBody.style.cursor = "grab";
  }

  function onBotRobotClick() {
    if (botRobotMoved) { botRobotMoved = false; return; }
    if (botExpanded) {
      botUserCollapsed = true;
      hideBotPanel();
    } else {
      botUserCollapsed = false;
      showBotPanel();
    }
  }

  function showBotRobot() {
    const robot = ensureBotRobot();
    robot.style.display = controlLayerHidden ? "none" : "block";
  }

  function hideBotRobot() {
    if (botRobot) botRobot.style.display = "none";
    clearBotRobotBubble();
  }

  function setBotRobotBubble(text, ms = 3200, state = "normal") {
    const value = sanitizeIntent(text);
    if (!value) return clearBotRobotBubble();
    ensureBotRobot();
    botRobotBubbleText.textContent = value;
    const error = state === "error";
    const bg = error ? "#FFF1F1" : "#F2F3FF";
    const border = error ? "#F3B4B4" : "#C7CCF5";
    const color = error ? "#B91C1C" : "#3730A3";
    botRobotBubble.style.background = bg;
    botRobotBubble.style.borderColor = border;
    botRobotBubble.style.color = color;
    if (botRobotBubbleTail) {
      botRobotBubbleTail.style.background = bg;
      botRobotBubbleTail.style.borderColor = border;
    }
    botRobotBubble.style.display = controlLayerHidden ? "none" : "block";
    if (botRobotBubbleTimer) { clearTimeout(botRobotBubbleTimer); botRobotBubbleTimer = null; }
    if (ms > 0) botRobotBubbleTimer = setTimeout(clearBotRobotBubble, ms);
  }

  function clearBotRobotBubble() {
    if (botRobotBubbleTimer) { clearTimeout(botRobotBubbleTimer); botRobotBubbleTimer = null; }
    if (botRobotBubble) botRobotBubble.style.display = "none";
  }

  // Anchor the robot to the 1.0 phantom cursor tip (operation anchor). Body floats up-right of the tip.
  function anchorBotRobotToCursor(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const robot = ensureBotRobot();
    // The phantom-cursor arrow is the bot's "left hand": the head sits to the right of the tip so the
    // cursor lands just off the head's mid-left (a small gap keeps the arrow and head from overlapping;
    // head is 42x34, so top-17 centers the tip vertically on the head).
    const left = Math.max(8, Math.min(window.innerWidth - 64, x + 18));
    const top = Math.max(54, Math.min(window.innerHeight - 80, y - 17));
    robot.style.right = "auto";
    robot.style.bottom = "auto";
    robot.style.transition = "left .18s cubic-bezier(0.22,1,0.36,1), top .18s cubic-bezier(0.22,1,0.36,1)";
    robot.style.left = `${Math.round(left)}px`;
    robot.style.top = `${Math.round(top)}px`;
    robot.style.display = controlLayerHidden ? "none" : "block";
    // Prototype: mouse on the robot's lower-left, intent bubble on the RIGHT by default;
    // only flip to the left when the right side would overflow the viewport (and back if left also overflows).
    const headLeftAbs = left;
    const headRightAbs = left + 42;
    const bubbleW = 230;
    let side = "right";
    if (headRightAbs + 11 + bubbleW > window.innerWidth - 8) side = "left";
    if (side === "left" && headLeftAbs - 11 - bubbleW < 8) side = "right";
    setBotRobotBubbleSide(side);
  }

  // Return the robot to its resident bottom-right dock.
  function dockBotRobot() {
    if (!botRobot) return;
    botRobot.style.transition = "left .3s ease, top .3s ease";
    botRobot.style.left = "auto";
    botRobot.style.top = "auto";
    botRobot.style.right = "26px";
    botRobot.style.bottom = "30px";
    setBotRobotBubbleSide("left");
  }

  function setBotRobotBubbleSide(side) {
    if (!botRobotBubble || !botRobotBubbleTail) return;
    if (side === "right") {
      botRobotBubble.style.right = "auto";
      botRobotBubble.style.left = "100%";
      botRobotBubble.style.marginRight = "0";
      botRobotBubble.style.marginLeft = "11px";
      botRobotBubbleTail.style.right = "auto";
      botRobotBubbleTail.style.left = "-5px";
      botRobotBubbleTail.style.borderTop = "0";
      botRobotBubbleTail.style.borderRight = "0";
      botRobotBubbleTail.style.borderBottom = "";
      botRobotBubbleTail.style.borderLeft = "";
    } else {
      botRobotBubble.style.left = "auto";
      botRobotBubble.style.right = "100%";
      botRobotBubble.style.marginLeft = "0";
      botRobotBubble.style.marginRight = "11px";
      botRobotBubbleTail.style.left = "auto";
      botRobotBubbleTail.style.right = "-5px";
      botRobotBubbleTail.style.borderBottom = "0";
      botRobotBubbleTail.style.borderLeft = "0";
      botRobotBubbleTail.style.borderTop = "";
      botRobotBubbleTail.style.borderRight = "";
    }
  }

  // Lightweight press/work feedback while the agent drags or acts.
  function setBotRobotWorking(on) {
    if (!botRobotHead) return;
    botRobotHead.style.transform = on ? "scale(0.9) rotate(-3deg)" : "";
  }

  function ensureBotPanel() {
    if (botPanel) return botPanel;
    ensureBotOverlayStyles();
    botPanel = document.createElement("section");
    botPanel.id = "blade-bot-console-panel";
    botPanel.setAttribute("aria-label", "Blade 智能体");
    botPanel.style.cssText = `
      position:fixed;z-index:2147483645;width:344px;right:20px;bottom:110px;
      display:none;flex-direction:column;max-height:min(560px,calc(100vh - 160px));
      border-radius:16px;background:#fff;border:1px solid #e3e6ef;
      box-shadow:0 24px 60px rgba(15,23,42,.22);overflow:hidden;
      animation:bot-rise .2s ease;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      color:#1f2330;pointer-events:auto;
    `;
    botPanel.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid #eceef4;">
        <span style="width:26px;height:26px;border-radius:7px;background:#1f2330;color:#fff;display:grid;place-items:center;font-weight:700;font-size:12px;">B</span>
        <div style="flex:1;min-width:0;">
          <div style="font-size:13px;font-weight:600;line-height:1.2;">Blade 智能体</div>
          <div style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:#6b7280;margin-top:1px;">
            <span style="width:7px;height:7px;border-radius:50%;background:#16a34a;animation:bot-pulse 1.6s ease-in-out infinite;"></span>已连接当前网页
          </div>
        </div>
        <button class="blade-bot-collapse" title="收起" type="button" style="width:26px;height:26px;border:1px solid #e3e6ef;border-radius:7px;background:#fff;color:#6b7280;cursor:pointer;font-size:14px;line-height:1;">-</button>
      </div>
      <!-- result artifact card: only appears after a task produces a summary (轻量优先，无常驻建议) -->
      <div class="blade-bot-result" style="display:none;margin:12px 14px 0;border:1px solid #d9deec;border-radius:12px;overflow:hidden;background:#fff;box-shadow:0 4px 14px rgba(49,46,129,.08);">
        <div style="display:flex;align-items:center;gap:8px;padding:9px 11px;background:#f5f6ff;border-bottom:1px solid #e6e8f5;">
          <span class="blade-bot-result-icon" style="width:20px;height:20px;border-radius:6px;background:#16a34a;color:#fff;display:grid;place-items:center;font-size:11px;font-weight:700;">✓</span>
          <span class="blade-bot-result-title" style="flex:1;font-size:12.5px;font-weight:600;color:#1f2330;">已完成</span>
          <button class="blade-bot-result-dismiss" title="关闭" type="button" style="width:20px;height:20px;border:0;border-radius:5px;background:transparent;color:#9aa3b2;cursor:pointer;font-size:13px;line-height:1;">×</button>
        </div>
        <div style="padding:10px 11px;">
          <div class="blade-bot-result-text" style="font-size:12px;line-height:1.55;color:#4b5162;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;"></div>
          <div style="display:flex;gap:7px;margin-top:9px;">
            <button class="blade-bot-result-copy" type="button" style="flex:1;height:32px;border:1px solid #d8dde8;border-radius:8px;background:#fff;color:#1f2330;font:inherit;font-size:12px;font-weight:600;cursor:pointer;">复制摘要</button>
            <button class="blade-bot-result-full" type="button" style="flex:1;height:32px;border:0;border-radius:8px;background:#eef2ff;color:#4f46e5;font:inherit;font-size:12px;font-weight:600;cursor:pointer;">查看全文</button>
          </div>
        </div>
      </div>
      <div style="padding:10px 12px;border-top:1px solid #eceef4;background:#fff;">
        <div style="display:grid;grid-template-columns:1fr auto;gap:7px;margin-bottom:8px;">
          <input class="blade-bot-composer" placeholder="让助手在这页上做点什么..." style="height:36px;padding:0 11px;border:1px solid #d8dde8;border-radius:9px;font-size:13px;outline:none;font-family:inherit;">
          <button class="blade-bot-send" type="button" style="height:36px;padding:0 16px;border:0;border-radius:9px;background:#4f46e5;color:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer;">发送</button>
        </div>
        <button class="blade-bot-open-full" type="button" style="display:flex;align-items:center;justify-content:center;gap:7px;width:100%;height:36px;border:0;border-radius:9px;background:#eef2ff;color:#4f46e5;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3H5a2 2 0 0 0-2 2v4"></path><path d="M15 3h4a2 2 0 0 1 2 2v4"></path><path d="M9 21H5a2 2 0 0 1-2-2v-4"></path><path d="M15 21h4a2 2 0 0 0 2-2v-4"></path></svg>
          展开完整助手 · 查看完整过程
        </button>
      </div>
    `;
    botPanelInput = botPanel.querySelector(".blade-bot-composer");
    botPanel.querySelector(".blade-bot-collapse")?.addEventListener("click", () => {
      botUserCollapsed = true;
      hideBotPanel();
      showBotRobot();
    });
    botPanel.querySelector(".blade-bot-send")?.addEventListener("click", submitBotPanelTask);
    botPanelInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submitBotPanelTask(); }
    });
    botPanel.querySelector(".blade-bot-open-full")?.addEventListener("click", openFullAssistantFromBotPanel);
    botPanel.querySelector(".blade-bot-result-dismiss")?.addEventListener("click", clearBotTaskResult);
    botPanel.querySelector(".blade-bot-result-copy")?.addEventListener("click", copyBotTaskResult);
    botPanel.querySelector(".blade-bot-result-full")?.addEventListener("click", openFullAssistantFromBotPanel);
    document.body.appendChild(botPanel);
    renderBotPanelResult();
    return botPanel;
  }

  // Post-task result card (summary only this pass; file download is a fast-follow).
  function renderBotPanelResult() {
    const card = botPanel?.querySelector(".blade-bot-result");
    const text = botPanel?.querySelector(".blade-bot-result-text");
    if (!card || !text) return;
    if (botTaskResultText) {
      text.textContent = botTaskResultText;
      const icon = card.querySelector(".blade-bot-result-icon");
      const title = card.querySelector(".blade-bot-result-title");
      if (icon) {
        icon.textContent = botTaskResultFailed ? "!" : "✓";
        icon.style.background = botTaskResultFailed ? "#dc2626" : "#16a34a";
      }
      if (title) title.textContent = botTaskResultFailed ? "未完成" : "已完成";
      card.style.display = "block";
    } else {
      card.style.display = "none";
    }
  }

  function setBotTaskResult(summary, failed = false) {
    botTaskResultText = String(summary || "").trim();
    botTaskResultFailed = Boolean(failed);
    renderBotPanelResult();
  }

  function clearBotTaskResult() {
    botTaskResultText = "";
    botTaskResultFailed = false;
    renderBotPanelResult();
  }

  function copyBotTaskResult() {
    if (!botTaskResultText) return;
    try {
      navigator.clipboard?.writeText(botTaskResultText);
      setBotRobotBubble("摘要已复制到剪贴板", 2400);
    } catch {}
  }

  async function openFullAssistantFromBotPanel() {
    try {
      const result = await chrome.runtime.sendMessage({
        type: "bot:openFullAssistant",
        draft: String(botPanelInput?.value || "").trim(),
      });
      if (result && result.success === false) {
        console.warn("[Blade] open full assistant failed:", result.error);
        setBotRobotBubble(`打不开完整助手：${result.error || "未知错误"}`, 5000, "error");
      }
    } catch (error) {
      console.warn("[Blade] open full assistant message failed:", error);
      setBotRobotBubble("打不开完整助手，请点扩展图标打开", 5000, "error");
    }
  }

  // Submit a task straight from the in-page panel: it runs through the exact same backend as the
  // side panel (same session, same engine.chat) via the browser-extension REST adapter — the bot
  // is just the in-page skin. The full transcript stays available by expanding the full assistant.
  async function submitBotPanelTask() {
    const task = String(botPanelInput?.value || "").trim();
    if (!task) {
      botPanelInput?.focus();
      setBotRobotBubble("先告诉我要在这页做什么", 2600);
      return;
    }
    botPanelInput.value = "";
    clearBotTaskResult();
    setBotRobotBubble("收到，我来处理这一页…", 0);
    try {
      const result = await chrome.runtime.sendMessage({ type: "bot:submitTask", task });
      if (result && result.success === false) {
        setBotRobotBubble(`没接住这个任务：${result.error || "未知错误"}`, 5000, "error");
      }
    } catch (error) {
      console.warn("[Blade] submit task failed:", error);
      setBotRobotBubble("发送失败，请重试", 5000, "error");
    }
  }

  function ensureBotMiniDock() {
    if (botMiniDock) return botMiniDock;
    ensureBotOverlayStyles();
    botMiniDock = document.createElement("button");
    botMiniDock.id = "blade-bot-mini-dock";
    botMiniDock.type = "button";
    botMiniDock.setAttribute("aria-label", "展开 Blade 助手");
    botMiniDock.style.cssText = `
      position:fixed;z-index:2147483645;right:0;top:42vh;display:none;
      align-items:center;cursor:pointer;pointer-events:auto;border:0;background:transparent;
      padding:0 0 0 12px;color:inherit;font:inherit;user-select:none;
    `;
    botMiniDock.innerHTML = `
      <span class="blade-bot-mini-text" style="font-size:11.5px;font-weight:600;color:#3730a3;white-space:nowrap;">在线 · 点我展开</span>
      <span aria-hidden="true" style="position:relative; width:30px; height:26px; flex:0 0 auto; border-radius:11px 4px 4px 11px; background:linear-gradient(160deg,#ffffff,#eef1fb); border:1px solid #dfe3f2; box-shadow:-6px 8px 22px rgba(49,46,129,.24), inset 0 1px 2px #fff; animation:bot-hpulse 2.2s ease-in-out infinite;">
        <span style="position:absolute; inset:6px 7px 7px 6px; border-radius:6px; background:#1E1B4B; display:flex; align-items:center; justify-content:center; gap:4px;">
          <span style="width:5px;height:5px;border-radius:50%;background:#EEF2FF;box-shadow:0 0 5px rgba(129,140,248,.9);animation:bot-blink 4.6s ease-in-out infinite;"></span>
          <span style="width:5px;height:5px;border-radius:50%;background:#EEF2FF;box-shadow:0 0 5px rgba(129,140,248,.9);animation:bot-blink 4.6s ease-in-out infinite;"></span>
        </span>
        <span class="blade-bot-mini-dot" style="position:absolute; left:-3px; top:-3px; width:8px; height:8px; border-radius:50%; background:#16a34a; border:1.5px solid #fff;"></span>
      </span>
      <span aria-hidden="true" style="width:5px; height:44px; flex:0 0 auto; margin-left:2px; border-radius:4px 0 0 4px; background:linear-gradient(180deg,#4f46e5,#6366f1);"></span>
    `;
    botMiniDock.addEventListener("mouseenter", () => {
      botMiniDock.dataset.peek = "true";
    });
    botMiniDock.addEventListener("mouseleave", () => {
      delete botMiniDock.dataset.peek;
    });
    botMiniDock.addEventListener("click", connectCurrentTabFromBotMiniDock);
    document.body.appendChild(botMiniDock);
    return botMiniDock;
  }

  function setBotMiniDockText(text) {
    const node = botMiniDock?.querySelector(".blade-bot-mini-text");
    if (node) node.textContent = text;
  }

  function setBotMiniDockDot(color) {
    const node = botMiniDock?.querySelector(".blade-bot-mini-dot");
    if (node) node.style.background = color;
  }

  async function connectCurrentTabFromBotMiniDock() {
    if (botMiniDockState.connected) {
      showBotPanel();
      return;
    }
    if (botMiniDockState.connecting) return;
    botMiniDockState = { ...botMiniDockState, connecting: true };
    setBotMiniDockText("正在连接当前网页");
    setBotMiniDockDot("#4f46e5");
    try {
      const result = await chrome.runtime.sendMessage({ type: "bot:connectCurrentTab" });
      if (!result?.success) throw new Error(result?.error || "连接失败");
      botMiniDockState = { ...botMiniDockState, connecting: false, connected: true };
      setBotMiniDockText("已连接当前网页");
      setBotMiniDockDot("#16a34a");
      hideBotMiniDock();
      botUserCollapsed = false;
      showBotRobot();
      showBotPanel();
      if (!botGreeted) {
        botGreeted = true;
        setBotRobotBubble("已连接当前网页，需要我做什么？");
      }
    } catch (error) {
      botMiniDockState = { ...botMiniDockState, connecting: false, connected: false };
      setBotMiniDockText(error?.message || "这个页面暂时无法操作");
      setBotMiniDockDot("#d97706");
    }
  }

  function showBotMiniDock(state = botMiniDockState) {
    botMiniDockState = { ...botMiniDockState, ...state };
    const dock = ensureBotMiniDock();
    dock.style.display = controlLayerHidden ? "none" : "inline-flex";
    if (botMiniDockState.connected) {
      setBotMiniDockText("已连接当前网页");
      setBotMiniDockDot("#16a34a");
    } else if (!botMiniDockState.connecting) {
      setBotMiniDockText("在线 · 点我展开");
      setBotMiniDockDot("#16a34a");
    }
  }

  function hideBotMiniDock() {
    if (botMiniDock) botMiniDock.style.display = "none";
  }

  function showBotPanel(state = botMiniDockState) {
    botMiniDockState = { ...botMiniDockState, ...state };
    const panel = ensureBotPanel();
    renderBotPanelResult();
    panel.style.display = controlLayerHidden ? "none" : "flex";
    botExpanded = true;
    hideBotMiniDock();
    showBotRobot();
  }

  function hideBotPanel() {
    if (botPanel) botPanel.style.display = "none";
    botExpanded = false;
  }

  // --- Phase 6: in-page high-risk confirm / clarification bubble (AskUserQuestion) ---
  // The agent decides risk (browser_safety_context → AskUserQuestion), the session pauses on
  // waiting_for_input, and the background poller relays the pending question here. We render the
  // confirm/取消 bubble in the page and answer it via bot:answerTask — same session, same
  // askuser_answer resume the side panel uses. No side panel is opened (req 9, 方案 B).
  function ensureBotAskUser() {
    if (botAskUser) return botAskUser;
    ensureBotOverlayStyles();
    botAskUser = document.createElement("section");
    botAskUser.id = "blade-bot-askuser";
    botAskUser.setAttribute("aria-label", "Blade 助手确认");
    botAskUser.style.cssText = `
      position:fixed;z-index:2147483646;width:328px;right:20px;bottom:110px;display:none;
      flex-direction:column;max-height:min(560px,calc(100vh - 160px));border-radius:16px;
      background:#fff;border:1px solid #e3e6ef;box-shadow:0 24px 60px rgba(15,23,42,.24);
      overflow:hidden;animation:bot-rise .2s ease;pointer-events:auto;color:#1f2330;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
    `;
    botAskUser.innerHTML = `
      <div style="display:flex;align-items:center;gap:9px;padding:12px 14px;border-bottom:1px solid #eceef4;">
        <span style="width:26px;height:26px;border-radius:7px;background:#fff7ed;color:#c2410c;display:grid;place-items:center;font-size:15px;">!</span>
        <div style="flex:1;min-width:0;font-size:13px;font-weight:600;">需要你确认一下</div>
      </div>
      <div class="blade-bot-ask-body" style="padding:12px 14px;overflow-y:auto;"></div>
      <div style="display:flex;gap:8px;padding:10px 14px;border-top:1px solid #eceef4;background:#fbfbfe;">
        <button class="blade-bot-ask-cancel" type="button" style="flex:1;height:36px;border:1px solid #e3e6ef;border-radius:9px;background:#fff;color:#6b7280;font:inherit;font-size:13px;font-weight:600;cursor:pointer;">取消</button>
        <button class="blade-bot-ask-confirm" type="button" style="flex:1;height:36px;border:0;border-radius:9px;background:#4f46e5;color:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer;opacity:.55;">确认</button>
      </div>
    `;
    botAskUser.querySelector(".blade-bot-ask-cancel").addEventListener("click", () => submitBotAskUser(true));
    botAskUser.querySelector(".blade-bot-ask-confirm").addEventListener("click", () => submitBotAskUser(false));
    document.body.appendChild(botAskUser);
    return botAskUser;
  }

  function botAskUserAllAnswered() {
    if (!botAskUserPending) return false;
    return botAskUserPending.questions.every((_, i) => {
      if (botAskUserUsingCustom.has(i)) return (botAskUserCustom.get(i) || "").trim().length > 0;
      return (botAskUserSelections.get(i)?.size || 0) > 0;
    });
  }

  function updateBotAskUserConfirm() {
    const confirm = botAskUser?.querySelector(".blade-bot-ask-confirm");
    if (confirm) confirm.style.opacity = botAskUserAllAnswered() ? "1" : ".55";
  }

  function renderBotAskUser(toolCallId, questions) {
    const card = ensureBotAskUser();
    botAskUserPending = { toolCallId, questions };
    botAskUserSelections = new Map();
    botAskUserCustom = new Map();
    botAskUserUsingCustom = new Set();
    const body = card.querySelector(".blade-bot-ask-body");
    body.replaceChildren();
    questions.forEach((q, qIdx) => {
      const multi = q.multiSelect === true;
      const block = document.createElement("div");
      block.style.cssText = qIdx > 0 ? "margin-top:14px;" : "";
      const qText = document.createElement("div");
      qText.textContent = String(q.question || "");
      qText.style.cssText = "font-size:13px;font-weight:600;line-height:1.45;margin-bottom:9px;color:#1f2330;";
      block.appendChild(qText);
      (Array.isArray(q.options) ? q.options : []).forEach((opt, optIdx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.style.cssText = "display:block;width:100%;text-align:left;margin-bottom:7px;padding:9px 11px;border:1px solid #e3e6ef;border-radius:9px;background:#fafbff;color:#1f2330;font:inherit;cursor:pointer;transition:border-color .12s,background .12s;";
        const label = document.createElement("div");
        label.textContent = String(opt.label || "");
        label.style.cssText = "font-size:13px;font-weight:600;";
        btn.appendChild(label);
        if (opt.description) {
          const desc = document.createElement("div");
          desc.textContent = String(opt.description);
          desc.style.cssText = "font-size:11.5px;color:#6b7280;margin-top:2px;line-height:1.4;";
          btn.appendChild(desc);
        }
        btn.addEventListener("click", () => toggleBotAskOption(qIdx, optIdx, multi));
        block.appendChild(btn);
      });
      const customWrap = document.createElement("div");
      customWrap.style.cssText = "display:flex;align-items:center;gap:7px;margin-top:2px;padding:8px 11px;border:1px solid #e3e6ef;border-radius:9px;background:#fff;";
      const customLabel = document.createElement("span");
      customLabel.textContent = "其他：";
      customLabel.style.cssText = "font-size:12px;color:#6b7280;flex:0 0 auto;";
      const customInput = document.createElement("input");
      customInput.type = "text";
      customInput.placeholder = "输入你的答案...";
      customInput.style.cssText = "flex:1;min-width:0;border:0;outline:none;background:transparent;font:inherit;font-size:13px;color:#1f2330;";
      customInput.addEventListener("focus", () => focusBotAskCustom(qIdx));
      customInput.addEventListener("input", () => { botAskUserCustom.set(qIdx, customInput.value); updateBotAskUserConfirm(); });
      customWrap.appendChild(customLabel);
      customWrap.appendChild(customInput);
      block.appendChild(customWrap);
      body.appendChild(block);
    });
    updateBotAskUserConfirm();
  }

  function paintBotAskOptions(qIdx) {
    if (!botAskUser) return;
    const blocks = botAskUser.querySelectorAll(".blade-bot-ask-body > div");
    const block = blocks[qIdx];
    if (!block) return;
    const selected = botAskUserSelections.get(qIdx) || new Set();
    const custom = botAskUserUsingCustom.has(qIdx);
    block.querySelectorAll("button").forEach((btn, optIdx) => {
      const on = selected.has(optIdx);
      btn.style.borderColor = on ? "#4f46e5" : "#e3e6ef";
      btn.style.background = on ? "#eef2ff" : "#fafbff";
    });
    const customWrap = block.lastElementChild;
    if (customWrap) customWrap.style.borderColor = custom ? "#4f46e5" : "#e3e6ef";
  }

  function toggleBotAskOption(qIdx, optIdx, multi) {
    const set = botAskUserSelections.get(qIdx) || new Set();
    if (multi) {
      if (set.has(optIdx)) set.delete(optIdx); else set.add(optIdx);
    } else {
      set.clear(); set.add(optIdx);
    }
    botAskUserSelections.set(qIdx, set);
    botAskUserUsingCustom.delete(qIdx);
    paintBotAskOptions(qIdx);
    updateBotAskUserConfirm();
  }

  function focusBotAskCustom(qIdx) {
    botAskUserSelections.delete(qIdx);
    botAskUserUsingCustom.add(qIdx);
    paintBotAskOptions(qIdx);
    updateBotAskUserConfirm();
  }

  function showBotAskUser(toolCallId, questions) {
    if (!toolCallId || !Array.isArray(questions) || questions.length === 0) return;
    if (toolCallId === botAskUserAnsweredId) return; // ignore stale re-relay of an answered question
    // Bring the robot home so the confirm bubble sits beside its resident dock, then render.
    dockBotRobot();
    showBotRobot();
    setBotRobotBubble("我需要你确认一下再继续", 0);
    renderBotAskUser(toolCallId, questions);
    botAskUser.style.display = controlLayerHidden ? "none" : "flex";
  }

  function hideBotAskUser() {
    if (botAskUser) botAskUser.style.display = "none";
  }

  function submitBotAskUser(cancel) {
    const pending = botAskUserPending;
    if (!pending) return;
    if (!cancel && !botAskUserAllAnswered()) return;
    const { toolCallId, questions } = pending;
    const selections = {};
    const custom = {};
    const parts = [];
    if (cancel) {
      questions.forEach((q, i) => {
        custom[i] = "取消，请不要执行这个操作";
        parts.push(`- ${q.question} -> 取消`);
      });
    } else {
      questions.forEach((q, i) => {
        if (botAskUserUsingCustom.has(i)) {
          const text = (botAskUserCustom.get(i) || "").trim();
          custom[i] = text;
          parts.push(`- ${q.question} -> ${text}`);
        } else {
          const sel = [...(botAskUserSelections.get(i) || [])].sort((a, b) => a - b);
          selections[i] = sel;
          const opts = Array.isArray(q.options) ? q.options : [];
          parts.push(`- ${q.question} -> ${sel.map((k) => opts[k]?.label || "").join(", ")}`);
        }
      });
    }
    const answerText = `关于需要确认的问题，用户的回答如下：\n${parts.join("\n")}`;
    // Optimistically hide the card while the resume is in flight, but do NOT mark the question
    // answered yet: the session stays waiting_for_input until the resume is acknowledged, so if the
    // send fails we must be able to bring the confirm card back for a retry (a high-risk action must
    // not be left stuck with no confirm UI). Only finalize (mark answered) once the resume succeeds.
    hideBotAskUser();
    setBotRobotBubble(cancel ? "好的，已取消这个操作" : "收到，继续处理…", 0);
    const restoreForRetry = (message) => {
      setBotRobotBubble(message, 5000, "error");
      showBotAskUser(toolCallId, questions);
    };
    chrome.runtime
      .sendMessage({ type: "bot:answerTask", toolCallId, answerText, selections, custom })
      .then((result) => {
        if (result && result.success === false) {
          restoreForRetry(`没能提交回答：${result.error || "未知错误"}`);
        } else {
          botAskUserAnsweredId = toolCallId;
          botAskUserPending = null;
        }
      })
      .catch((error) => {
        console.warn("[Blade] answer task failed:", error);
        restoreForRetry("提交回答失败，请重试");
      });
  }

  function applyBotConnectionState(state) {
    botMiniDockState = { ...botMiniDockState, ...state };
    if (!state.hasAuth || !state.connectable) {
      hideBotMiniDock();
      hideBotPanel();
      hideBotRobot();
      // 登出/失联时若正挂着确认卡片：一并清掉待答的 AskUser，避免残留卡片把回答提交到已停止/
      // 未鉴权的会话（也让 showAllControlLayer 不再把陈旧的 pending 卡片恢复出来）。
      hideBotAskUser();
      botAskUserPending = null;
      return;
    }
    if (state.connected) {
      hideBotMiniDock();
      showBotRobot();
      if (botUserCollapsed) hideBotPanel();
      else showBotPanel(state);
    } else {
      hideBotPanel();
      hideBotRobot();
      showBotMiniDock(state);
      // 仍登录但已断开（停止/解绑本 tab）时同样要清掉待答的 AskUser 确认卡片，否则卡片会残留、
      // 还会被 SHOW_CONTROL_LAYER 恢复出来，让用户把回答提交到一个已解绑的会话。
      hideBotAskUser();
      botAskUserPending = null;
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
    // Bot works alongside the 1.0 phantom cursor: whenever the agent is acting on any auth'd
    // controllable page (bot task, side panel task, or an agent-opened tab), the robot follows
    // the operation anchor and its console panel steps aside.
    if (botMiniDockState.hasAuth && botMiniDockState.connectable) {
      botAgentActive = true;
      botPanelBeforeWork = botExpanded;
      hideBotPanel();
      hideBotMiniDock();
      showBotRobot();
      anchorBotRobotToCursor(lastX, lastY);
    }
  }

  // Take the pet out of the operating pose and settle it back to its resting spot.
  // `bubbleText` is a short closing line (or "" to just clear the stale intent bubble).
  // At task end the panel is left collapsed (the result lives in the card, surfaced when the user
  // reopens the panel) — the pet just rests at its bottom-right dock.
  function retractBotFromWork(bubbleText) {
    if (!botAgentActive) return;
    botAgentActive = false;
    setBotRobotWorking(false);
    if (bubbleText) setBotRobotBubble(bubbleText, 8000);
    else clearBotRobotBubble();
    if (botMiniDockState.connected) {
      hideBotPanel();
      dockBotRobot();
    } else if (botMiniDockState.hasAuth && botMiniDockState.connectable) {
      // not a resident (user-connected) bot on this tab: retract to the edge mini dock
      hideBotRobot();
      showBotMiniDock();
    } else {
      hideBotRobot();
    }
  }

  // Short closing line for the robot bubble at task end — never the last action's description.
  function wrapUpBubbleText(summary) {
    return summary && summary.trim()
      ? "处理好了，结果我放在面板里了"
      : "这一页处理好了，需要别的随时叫我";
  }

  // Tear down the 1.0 agent working layer (phantom cursor, glow border, stop button). Shared by
  // unbind (deactivate) and task completion so the cursor/glow don't linger after the task ends.
  function hideAgentWorkingLayer() {
    isActive = false;
    clearIntent();
    hideGlow();
    if (stopContainer && stopContainer.parentNode) {
      stopContainer.parentNode.removeChild(stopContainer);
      stopContainer = null;
    }
    setTimeout(() => { if (!isActive) removeCursor(); }, 300);
  }

  function deactivate() {
    hideAgentWorkingLayer();
    // Unbind/stop: settle the pet back to its dock without a closing line (the task didn't finish here).
    retractBotFromWork("");
  }

  const notifyUserPageInteraction = (event) => {
    if (!event.isTrusted) return;
    chrome.runtime.sendMessage({
      type: "USER_PAGE_INTERACTION",
      occurred_at: Date.now(),
    }).catch(() => null);
  };
  window.addEventListener("pointerdown", notifyUserPageInteraction, true);
  window.addEventListener("keydown", notifyUserPageInteraction, true);

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "SHOW_AGENT_INDICATORS") { activate(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_AGENT_INDICATORS") { deactivate(); sendResponse({ success: true }); }
    else if (msg.type === "UPDATE_PHANTOM_CURSOR") {
      if (botAgentActive) anchorBotRobotToCursor(msg.x, msg.y);
      moveCursor(msg.x, msg.y).then(() => sendResponse({ success: true }));
      return true;
    }
    else if (msg.type === "SET_CURSOR_DRAGGING") {
      setCursorDragging(msg.dragging);
      if (botAgentActive) setBotRobotWorking(msg.dragging);
      sendResponse({ success: true });
    }
    else if (msg.type === "SET_AGENT_INTENT") {
      // While the Bot robot is active it carries the intent in its own bubble; otherwise fall back to the cursor bubble.
      if (botAgentActive) setBotRobotBubble(msg.text, 90000, msg.state);
      else setIntent(msg.text, msg.state);
      sendResponse({ success: true });
    }
    else if (msg.type === "CLEAR_AGENT_INTENT") { clearIntent(); clearBotRobotBubble(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_CONTROL_LAYER") { hideAllControlLayer(); sendResponse({ success: true }); }
    else if (msg.type === "SHOW_CONTROL_LAYER") { showAllControlLayer(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_FOR_TOOL_USE") {
      // 覆盖层改为点击穿透（而非仅隐藏停止按钮）：桌宠/面板/气泡与目标控件重叠时，合成点击
      // 不再误落到覆盖层，而是穿透到其下方的真实控件；同时避免每次动作隐藏再显示的闪烁。
      setToolUsePassthrough(true);
      if (stopContainer) stopContainer.style.display = "none";
      sendResponse({ success: true });
    }
    else if (msg.type === "SHOW_AFTER_TOOL_USE") {
      setToolUsePassthrough(false);
      if (isActive && stopContainer) stopContainer.style.display = "";
      sendResponse({ success: true });
    }
    else if (msg.type === "BOT_CONNECTION_STATE") { applyBotConnectionState(msg); sendResponse({ success: true }); }
    else if (msg.type === "BOT_TASK_UPDATE") {
      // During active operation the intent bubbles (SET_AGENT_INTENT) drive the pet; the task
      // result is shown when work ends (here if already idle, else buffered for deactivate()).
      if (msg.phase === "askuser") {
        // Agent paused for a high-risk confirm / clarification: render the in-page confirm bubble.
        showBotAskUser(msg.toolCallId, msg.questions);
      } else if (msg.phase === "failed") {
        // Backend ended in failure/interruption: settle the pet like `done`, but present a failure
        // result card + closing line (not the success "已完成"), so the user has an error/retry path.
        hideBotAskUser();
        setBotTaskResult(msg.text || "任务未完成或被中断，可点开面板重试。", true);
        hideAgentWorkingLayer();
        const failWrap = "这一页没能处理完，点开面板看看或重试";
        if (botAgentActive) retractBotFromWork(failWrap);
        else if (botMiniDockState.connected) { dockBotRobot(); setBotRobotBubble(failWrap, 8000, "error"); }
      } else if (msg.phase === "done") {
        hideBotAskUser();
        // Post-task summary lives in the panel's result card (user opens the panel to view it).
        if (msg.text) setBotTaskResult(msg.text);
        // Task finished: the poller's `done` is the authoritative end-of-task signal, since
        // HIDE_AGENT_INDICATORS only fires on unbind. Take the pet out of the operating pose and
        // replace the last action's lingering intent bubble with a short closing line.
        const wrap = wrapUpBubbleText(msg.text);
        // Task finished: clear the lingering 1.0 phantom cursor / glow / stop button, then settle
        // the pet back to its bottom-right dock (panel collapsed) with a short closing line.
        hideAgentWorkingLayer();
        if (botAgentActive) retractBotFromWork(wrap);
        else if (botMiniDockState.connected) { dockBotRobot(); setBotRobotBubble(wrap, 8000); }
      } else if (msg.phase === "message" && !botAgentActive) {
        // Option A: never surface the raw assistant narration in the pet bubble — it reads like tool
        // logs ("我现在运行 blade browser read…"). While the task runs but the pet isn't mid
        // browser-action, show a calm generic line; concrete per-action intent (SET_AGENT_INTENT)
        // overrides this whenever the agent actually acts on the page. Full narration stays in the side panel.
        setBotRobotBubble("正在处理这一页…", 0);
      }
      sendResponse({ success: true });
    }
    // 2.0: the bot (robot / mini dock) is the connected indicator — never render the 1.0 bottom pill.
    // Pull the current bot connection state instead so a freshly bound tab shows the robot right away.
    else if (msg.type === "SHOW_STATIC_INDICATOR") { hideStaticPill(); requestBotConnectionState(); sendResponse({ success: true }); }
    else if (msg.type === "HIDE_STATIC_INDICATOR") { hideStaticPill(); sendResponse({ success: true }); }
  });

  // Pull our own connection state from the background: the background push (BOT_CONNECTION_STATE)
  // can arrive before this content script is listening, so on slow pages the entry would never show.
  function requestBotConnectionState() {
    try { chrome.runtime.sendMessage({ type: "bot:syncState" }).catch(() => {}); } catch {}
  }
  requestBotConnectionState();

  window.addEventListener("beforeunload", () => { deactivate(); hideStaticPill(); removeCursor(); });
})();
