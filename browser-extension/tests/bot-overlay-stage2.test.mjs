import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const extensionDir = path.resolve("browser-extension");
const background = await readFile(path.join(extensionDir, "background.js"), "utf8");
const visualIndicator = await readFile(path.join(extensionDir, "visual-indicator.js"), "utf8");
const accessibilityTree = await readFile(path.join(extensionDir, "accessibility-tree.js"), "utf8");

function messageBranch(source, messageType) {
  const start = source.indexOf(`msg.type === "${messageType}"`);
  assert.notEqual(start, -1, `missing ${messageType} message branch`);
  const next = source.indexOf("} else if (msg.type ===", start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

assert.match(
  background,
  /async function syncBotOverlayForTab\(tabId(?:,\s*tab = null)?\)[\s\S]*hasAuth = Boolean\(config\.auth\?\.accessToken\)[\s\S]*connectable = isControllableUrl\(tab\.url\)/s,
  "background should sync the Bot overlay from persisted login state and current-page connectability",
);

assert.match(
  background,
  /sidepanel:login[\s\S]*loginWithBA\(\)[\s\S]*syncBotOverlayForActiveTab\(\)/s,
  "background should refresh the in-page Bot entry after side panel login succeeds",
);

assert.match(
  background,
  /chrome\.tabs\.onActivated\.addListener[\s\S]*syncBotOverlayForTab\(tabId\)/s,
  "background should refresh the in-page Bot entry when the active tab changes",
);

assert.match(
  background,
  /chrome\.tabs\.onUpdated\.addListener[\s\S]*syncBotOverlayForTab\(tabId\)/s,
  "background should refresh the in-page Bot entry after navigations complete",
);

assert.doesNotMatch(
  visualIndicator,
  /blade-bot-entry|width:58px|height:58px|点击后连接当前网页/,
  "Bot entry should not use the rejected ad-hoc 58px robot button style",
);

assert.match(
  visualIndicator,
  /blade-bot-mini-dock/,
  "Bot entry should follow the prototype mini dock robot style",
);

assert.match(
  visualIndicator,
  /在线 · 点我展开/,
  "Bot mini dock should use the prototype collapsed copy",
);

assert.match(
  visualIndicator,
  /width:30px; height:26px[\s\S]*width:5px; height:44px|width:30px;height:26px[\s\S]*width:5px;height:44px/s,
  "Bot mini dock should use the prototype peeking head and slim rail dimensions",
);

assert.match(
  visualIndicator,
  /BOT_CONNECTION_STATE[\s\S]*applyBotConnectionState\(msg\)/s,
  "visual indicator should show or hide the prototype mini dock from background connection state messages",
);

assert.match(
  visualIndicator,
  /botMiniDock\.addEventListener\("click"[\s\S]*bot:connectCurrentTab/s,
  "clicking the Bot mini dock should request current-page connection from background",
);

assert.match(
  visualIndicator,
  /async function connectCurrentTabFromBotMiniDock\(\)\s*{\s*if \(botMiniDockState\.connected\) {\s*showBotPanel\(\);\s*return;\s*}\s*if \(botMiniDockState\.connecting\) return;/s,
  "clicking the collapsed Bot mini dock after connection should restore the lightweight panel",
);

assert.match(
  background,
  /msg\.type === "bot:connectCurrentTab"[\s\S]*ensureGroupAssistantContext\(tab\)[\s\S]*syncBotOverlayForTab\(tab\.id,\s*tab\)/s,
  "background should implement bot:connectCurrentTab by reusing the 1.0 group assistant connection path",
);

assert.doesNotMatch(
  messageBranch(background, "bot:connectCurrentTab"),
  /(chrome\.sidePanel\.open|openSidePanelForGroupTab)/,
  "bot:connectCurrentTab should not open the side panel by default",
);

assert.match(
  visualIndicator,
  /blade-bot-console-panel[\s\S]*width:344px[\s\S]*Blade 智能体/s,
  "connected Bot should expose the prototype lightweight console panel",
);

// The lightweight panel is kept minimal: no always-on suggestions, just a post-task result card + input.
assert.doesNotMatch(
  visualIndicator,
  /buildBotQuickTasks|blade-bot-quick-tasks/,
  "the lightweight panel must not carry always-on suggestion buttons",
);

assert.match(
  visualIndicator,
  /blade-bot-result[\s\S]*blade-bot-result-text[\s\S]*复制摘要[\s\S]*查看全文/s,
  "on task completion the lightweight panel should show a result card (summary + copy + view full)",
);

assert.match(
  visualIndicator,
  /msg\.phase === "done"[\s\S]*setBotTaskResult\(msg\.text\)/s,
  "the poller's done phase should populate the panel result card with the task summary",
);

assert.match(
  visualIndicator,
  /bot:openFullAssistant/,
  "Bot lightweight panel should offer an entry to open the full side panel assistant",
);

assert.match(
  background,
  /msg\.type === "bot:openFullAssistant"[\s\S]*openSidePanelForGroupTab\(sender\.tab\.id, sender\.tab\.windowId\)/s,
  "background should open the full assistant by reusing the side panel helper, passing windowId so the user gesture survives",
);

// chrome.sidePanel.open() only works inside the live user gesture (before the first await);
// the helper must open up front when a windowId is supplied rather than awaiting tabs.get first.
assert.match(
  background,
  /async function openSidePanelForGroupTab\(tabId, windowId\)[\s\S]*if \(windowId !== undefined && chrome\.sidePanel\?\.open\)[\s\S]*chrome\.sidePanel\.open\(\{ windowId \}\)[\s\S]*setOptions/s,
  "openSidePanelForGroupTab should open in the caller window before awaiting, to preserve the click gesture",
);

// --- phase 4: floating robot pet must be migrated from the prototype ---

assert.match(
  visualIndicator,
  /blade-bot-robot[\s\S]*width:42px;height:34px[\s\S]*bot-blink/s,
  "connected Bot should render the prototype floating robot (42x34 head with blinking eyes)",
);

assert.match(
  visualIndicator,
  /if \(state\.connected\)[\s\S]*showBotRobot\(\)/s,
  "a connected page should show the floating robot, not just the console panel",
);

assert.match(
  visualIndicator,
  /function onBotRobotClick\(\)[\s\S]*(showBotPanel|hideBotPanel)/s,
  "clicking the floating robot should toggle the lightweight console panel",
);

// --- phase 5: robot follows the 1.0 phantom cursor, not the user's real mouse ---

assert.match(
  visualIndicator,
  /msg\.type === "UPDATE_PHANTOM_CURSOR"[\s\S]*if \(botAgentActive\) anchorBotRobotToCursor\(msg\.x, msg\.y\)/s,
  "the robot should follow the 1.0 phantom cursor anchor while the agent is acting",
);

assert.match(
  visualIndicator,
  /function anchorBotRobotToCursor\([\s\S]*let side = "right"[\s\S]*setBotRobotBubbleSide\(side\)/s,
  "the intent bubble should sit on the robot's right by default (prototype), flipping left only near the right edge",
);

// Task end: the poller's `done` is the authoritative signal (HIDE_AGENT_INDICATORS only fires on unbind),
// so the pet must leave the operating pose and swap the last action's intent for a short closing line.
assert.match(
  visualIndicator,
  /msg\.phase === "done"[\s\S]*if \(botAgentActive\) retractBotFromWork\(wrap\)/s,
  "on task done the active pet should retract from the working pose with a wrap-up line",
);

assert.match(
  visualIndicator,
  /function wrapUpBubbleText\([\s\S]*结果我放在面板里了/s,
  "the task-end bubble should be a closing line, never the last action's description",
);

assert.match(
  visualIndicator,
  /msg\.type === "SET_AGENT_INTENT"[\s\S]*if \(botAgentActive\) setBotRobotBubble/s,
  "an active robot should carry the agent intent in its own Bot-style bubble",
);

// On unbind/stop, deactivate settles the pet back via the shared retract helper (which docks it).
assert.match(
  visualIndicator,
  /function deactivate\(\)[\s\S]*retractBotFromWork\(""\)/s,
  "deactivate should settle the pet back to its dock on unbind",
);
assert.match(
  visualIndicator,
  /function retractBotFromWork\([\s\S]*dockBotRobot\(\)/s,
  "retracting from work should return the resident robot to its dock",
);

// the robot must not follow the user's real mouse: its only real-mouse listener is the
// explicit drag handler, whose move callback must not re-anchor to a cursor position.
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const next = source.indexOf("\n  function ", start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}
assert.doesNotMatch(
  functionBody(visualIndicator, "onBotRobotMove"),
  /anchorBotRobotToCursor/,
  "onBotRobotMove (real-mouse drag) must not call anchorBotRobotToCursor",
);

// --- phase 5.5: in-page task submission reuses the side panel's REST chain + same session ---

assert.match(
  visualIndicator,
  /function submitBotPanelTask\(\)[\s\S]*chrome\.runtime\.sendMessage\(\{ type: "bot:submitTask", task \}\)/s,
  "the panel Send button should submit the task in-page via bot:submitTask, not just open the side panel",
);

assert.match(
  visualIndicator,
  /msg\.type === "BOT_TASK_UPDATE"/,
  "the pet should render task progress/result relayed from the background poller",
);

assert.match(
  background,
  /msg\.type === "bot:submitTask"[\s\S]*ensureBotSessionForTab\(tab\)[\s\S]*client\.chat\.send\(sessionId, task[\s\S]*browserSafetyContext: buildBrowserRuntimeContext\(sessionId\)/s,
  "bot:submitTask should reuse the browser-extension REST chat.send on a per-tab session with the full browser runtime context",
);

// the runtime context must tell the agent it operates on the current webpage (browser-control
// startup protocol), matching the side panel — not just the short safety boundary.
assert.match(
  background,
  /function buildBrowserRuntimeContext\(sessionId\)[\s\S]*浏览器助手运行协议[\s\S]*blade skill use browser-control/s,
  "bot tasks must send the same browser runtime protocol as the side panel so the agent knows to act on the page",
);

// lazy session creation on first task, mirroring 1.0's ensureSessionForCurrentPage
assert.match(
  background,
  /async function ensureBotSessionForTab\(tab\)[\s\S]*getBotSessionForTab\(tab\.id\)[\s\S]*createBrowserExtensionSession\([\s\S]*bindSessionToTab\(tab\.id, sessionId, tab\)/s,
  "ensureBotSessionForTab should lazily create the session then bind it to the tab (same session as the side panel)",
);

// in-page submit must NOT auto-open the side panel (req 4.1)
assert.doesNotMatch(
  messageBranch(background, "bot:submitTask"),
  /(chrome\.sidePanel\.open|openSidePanelForGroupTab)/,
  "bot:submitTask should present in-page and not auto-open the side panel",
);

// --- phase 6: page-read / screenshot must not capture the bot overlay; stop must cancel the task ---

// the bot overlay ids must be excluded from the accessibility-tree read (same as the 1.0 overlay)
for (const id of ["#blade-bot-robot", "#blade-bot-mini-dock", "#blade-bot-console-panel"]) {
  assert.ok(
    accessibilityTree.includes(id),
    `accessibility-tree should skip the bot overlay element ${id} so page reads are not polluted`,
  );
}
assert.match(
  accessibilityTree,
  /#pi-stop-container[^"]*#blade-bot-robot/,
  "the bot overlay ids must sit inside the same skip-selector as the 1.0 overlay",
);

// stopping the agent must also cancel the in-page bot task, before the binding is cleared
assert.match(
  background,
  /msg\.type === "STOP_AGENT"[\s\S]*stopBotTask\(tabId\)[\s\S]*userUnbind\(tabId\)/s,
  "STOP_AGENT should cancel the bot task before userUnbind clears the session binding",
);
assert.match(
  background,
  /async function stopBotTask\(tabId\)[\s\S]*stopBotTaskPolling\(tabId\)[\s\S]*client\.chat\.stop\(sessionId\)/s,
  "stopBotTask should stop the poller and cancel the running chat via the REST stop endpoint",
);

// --- phase 6 (方案 B): in-page high-risk confirmation via AskUserQuestion resume, no side panel ---

const baClient = await readFile(path.join(extensionDir, "ba-client.js"), "utf8");

// the REST chat.send must forward askuser_answer so the paused question can be resumed in-page
assert.match(
  baClient,
  /send\(sessionId, message, options = \{\}\)[\s\S]*askuser_answer: options\.askuserAnswer/s,
  "ba-client chat.send should forward askuser_answer to resume a paused AskUserQuestion",
);

// the poller must treat waiting_for_input as the pending-question signal and relay it to the pet
assert.match(
  background,
  /getSession\(sessionId\)[\s\S]*waiting_for_input[\s\S]*findLastBotAskUser\(messages\)/s,
  "the poller should detect the paused AskUserQuestion from the authoritative waiting_for_input status",
);
assert.match(
  background,
  /phase: "askuser"[\s\S]*toolCallId: pendingAsk\.toolCallId, questions: pendingAsk\.questions/s,
  "a pending confirm/question should be relayed to the pet via BOT_TASK_UPDATE(askuser)",
);
assert.match(
  background,
  /function findLastBotAskUser\(messages\)[\s\S]*AskUserQuestion[\s\S]*args\.questions/s,
  "findLastBotAskUser should extract the tool_call_id and questions from the AskUserQuestion tool call",
);

// answering must reuse the same session's REST resume (askuser_answer), never open the side panel
assert.match(
  background,
  /msg\.type === "bot:answerTask"[\s\S]*getBotSessionForTab\(tabId\)[\s\S]*client\.chat\.send\(sessionId,[\s\S]*askuserAnswer: \{\s*tool_call_id: toolCallId/s,
  "bot:answerTask should resume the same session via chat.send with the askuser_answer payload",
);
assert.doesNotMatch(
  messageBranch(background, "bot:answerTask"),
  /(chrome\.sidePanel\.open|openSidePanelForGroupTab)/,
  "bot:answerTask should answer in-page and not open the side panel",
);

// the pet renders the confirm bubble in-page and answers it via bot:answerTask (req 9)
assert.match(
  visualIndicator,
  /msg\.phase === "askuser"[\s\S]*showBotAskUser\(msg\.toolCallId, msg\.questions\)/s,
  "the pet should render the in-page confirm bubble when the background relays a pending question",
);
assert.match(
  visualIndicator,
  /function submitBotAskUser\(cancel\)[\s\S]*type: "bot:answerTask", toolCallId, answerText, selections, custom/s,
  "confirming or cancelling should answer the paused question via bot:answerTask (same session)",
);
assert.match(
  visualIndicator,
  /function submitBotAskUser\(cancel\)[\s\S]*if \(cancel\)[\s\S]*取消，请不要执行这个操作/s,
  "cancel should resume with an explicit cancel answer so the agent aborts the high-risk action",
);
assert.match(
  visualIndicator,
  /blade-bot-askuser[\s\S]*需要你确认一下[\s\S]*blade-bot-ask-confirm/s,
  "the confirm bubble should present the operation and a 确认/取消 choice",
);

// the confirm bubble must be hidden during page read / screenshot, like the rest of the bot overlay
assert.match(
  visualIndicator,
  /function hideAllControlLayer\(\)[\s\S]*if \(botAskUser\) botAskUser\.style\.display = "none"/s,
  "the confirm bubble must hide with the control layer during screenshots/page reads",
);
assert.ok(
  accessibilityTree.includes("#blade-bot-askuser"),
  "accessibility-tree should skip the confirm bubble so page reads are not polluted",
);

// --- follow-up polish (real-Chrome findings) ---

// #2: the content script must pull its own connection state on load (closes the push/ready race
// that left the collapsed bot missing on slow SPA pages), and the background must serve it.
assert.match(
  visualIndicator,
  /function requestBotConnectionState\(\)[\s\S]*chrome\.runtime\.sendMessage\(\{ type: "bot:syncState" \}\)/s,
  "the content script should pull its connection state from the background",
);
assert.match(
  visualIndicator,
  /requestBotConnectionState\(\);\s*\n\s*window\.addEventListener\("beforeunload"/s,
  "the content script should request its connection state on load",
);
assert.match(
  background,
  /msg\.type === "bot:syncState"[\s\S]*syncBotOverlayForTab\(sender\.tab\.id, sender\.tab\)/s,
  "background should answer bot:syncState by pushing the tab's overlay connection state",
);

// #1/#3: the 1.0 static pill must never render in 2.0 — the bot is the connected indicator.
assert.match(
  visualIndicator,
  /msg\.type === "SHOW_STATIC_INDICATOR"[\s\S]*hideStaticPill\(\); requestBotConnectionState\(\)/s,
  "SHOW_STATIC_INDICATOR should suppress the 1.0 pill and show the bot entry instead",
);
assert.doesNotMatch(
  visualIndicator,
  /"SHOW_STATIC_INDICATOR"[^}]*showStaticPill\(\)/s,
  "SHOW_STATIC_INDICATOR must not render the legacy bottom pill",
);

// #5/#6: a follow-up task on the same session must seed the poller baseline from existing messages,
// so it does not emit a stale "done" on the previous task's final reply before new output arrives.
assert.match(
  background,
  /function startBotTaskPolling\([\s\S]*const seedAndRun = async \(\)[\s\S]*getMessages\(sessionId\)[\s\S]*lastSerialized = JSON\.stringify\(seed\)[\s\S]*seedAndRun\(\)/s,
  "the poller should seed its baseline from existing messages so follow-up tasks don't instantly complete",
);

// completion must be driven by the authoritative terminal session status, not a fragile
// "messages stopped changing" guess that mis-fired on mid-task lulls and killed the poller early.
assert.match(
  background,
  /const terminal = status === "completed" \|\| status === "failed" \|\| status === "interrupted"[\s\S]*if \(\(sawActivity && terminal\) \|\| Date\.now\(\) >= deadline\)[\s\S]*relay\(failed \? "failed" : "done"/s,
  "the poller should emit done/failed only on a terminal session status (guarded by observed activity)",
);
// failed/interrupted must be relayed as a failure phase, not a success "done" (else the pet shows
// a completed result card with no error/retry path).
assert.match(
  background,
  /const failed = status === "failed" \|\| status === "interrupted"/s,
  "the poller must distinguish failed/interrupted from a successful completion",
);
assert.match(
  visualIndicator,
  /msg\.phase === "failed"[\s\S]*setBotTaskResult\(msg\.text[\s\S]*, true\)/s,
  "the pet should render a failure result card (not '已完成') when the backend ends in failure",
);
assert.doesNotMatch(
  background,
  /stableTicks/,
  "the fragile stable-ticks completion heuristic must be gone",
);

// on auth/connectability loss, a pending in-page AskUser card must be torn down too, so a stale
// confirm can't submit an answer to a stopped/unauthenticated session.
assert.match(
  visualIndicator,
  /if \(!state\.hasAuth \|\| !state\.connectable\)[\s\S]*hideBotAskUser\(\);\s*\n\s*botAskUserPending = null/s,
  "losing auth/connectability should clear the pending AskUser card and its pending state",
);

// tool execution must make the bot overlay click-through (pass synthetic clicks to the page control
// underneath) — the same "avoid mis-touch during tool use" idea as the stop button.
assert.match(
  visualIndicator,
  /msg\.type === "HIDE_FOR_TOOL_USE"[\s\S]*setToolUsePassthrough\(true\)/s,
  "HIDE_FOR_TOOL_USE should make the bot overlay click-through so synthetic clicks reach the page",
);
assert.match(
  visualIndicator,
  /html\[data-blade-tool-use\][\s\S]*#blade-bot-robot[\s\S]*pointer-events: none/s,
  "the tool-use passthrough style must neutralize the pet robot's pointer events",
);

// #4: at task end the lingering 1.0 phantom cursor / glow / stop must be torn down, and the pet
// settles back to its dock (panel collapsed) rather than staying mid-page.
assert.match(
  visualIndicator,
  /msg\.phase === "done"[\s\S]*hideAgentWorkingLayer\(\)[\s\S]*retractBotFromWork\(wrap\)/s,
  "task completion should clear the 1.0 working layer (phantom cursor/glow/stop) before retracting the pet",
);
assert.match(
  visualIndicator,
  /function hideAgentWorkingLayer\(\)[\s\S]*removeCursor\(\)/s,
  "hideAgentWorkingLayer should remove the phantom cursor so it doesn't linger after the task",
);
assert.match(
  visualIndicator,
  /function retractBotFromWork\([\s\S]*hideBotPanel\(\);\s*\n\s*dockBotRobot\(\)/s,
  "retracting from work should leave the panel collapsed with the pet docked bottom-right",
);

// #7 (option A): the pet must not echo the raw assistant narration (it reads like tool logs); while
// the task runs off-action it shows a calm generic line instead.
assert.doesNotMatch(
  visualIndicator,
  /msg\.phase === "message"[\s\S]{0,120}setBotRobotBubble\(msg\.text/s,
  "the pet must not surface the raw assistant narration text as its working bubble",
);
assert.match(
  visualIndicator,
  /msg\.phase === "message" && !botAgentActive[\s\S]*setBotRobotBubble\("正在处理这一页…"/s,
  "off-action task progress should show a calm generic working line, not the raw narration",
);
