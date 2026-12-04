// Real MV3 worker, isolated-world scripts and chrome.debugger; only the BA service is stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(
  new URL("../../web/e2e-sdk/package.json", import.meta.url),
);
const { chromium, expect } = require("@playwright/test");
const pwRequire = createRequire(require.resolve("@playwright/test"));
const coreRequire = createRequire(pwRequire.resolve("playwright"));
const { wsServer } = require(
  path.join(
    path.dirname(coreRequire.resolve("playwright-core")),
    "lib/utilsBundle.js",
  ),
);
const socketIoPackage = (await fs.readdir(path.join(root, "web/node_modules/.pnpm"))).find((name) => name.startsWith("socket.io@"));
const { Server: SocketIOServer } = require(path.join(root, "web/node_modules/.pnpm", socketIoPackage, "node_modules/socket.io"));
test("unpacked extension preserves conversation through native takeover and resume", async (t) => {
  const requests = [],
    results = new Map();
  let socket;
  const targets = new Map();
  const wire = [];
  let creates = 0;
  let secondRunResult = null;
  const secondInputs = [];
  let secondMessages = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: body ? JSON.parse(body) : null });
    if (req.url.startsWith("/page")) {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        '<html><head><title>出差申请</title></head><body style="height:4000px;font:18px system-ui"><h1>出差申请</h1><form><label>目的地 <input id="dest" value="北京"></label><button type="button" id="action" onclick="this.textContent=\'已确认\'">确认目的地</button><label>口令 <input type="password" value="secret-password"></label></form><a id="child" href="/page?child" target="_blank">打开详情</a></body></html>',
      );
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/sessions" && req.method === "POST") {
      creates++;
      res.end(JSON.stringify({ session_id: creates === 1 ? "original" : "second" }));
      return;
    }
    const endpoint = new URL(req.url, "http://localhost");
    if (endpoint.pathname === "/api/sessions/original/history") {
      res.end(JSON.stringify({ nodes: [], active_branch: null, branches: [] }));
      return;
    }
    if (endpoint.pathname === "/api/sessions/second/history") {
      const requestId = endpoint.searchParams.get("request_id");
      const consumed = secondInputs.some((input) => input.client_request_id === requestId);
      res.end(JSON.stringify(consumed
        ? { status: "consumed", requestId, executionId: "second-run" }
        : { status: "not_found", requestId }));
      return;
    }
    if (endpoint.pathname === "/api/sessions/second/runs/second-run") {
      res.end(JSON.stringify(secondRunResult));
      return;
    }
    if (endpoint.pathname.endsWith("/messages")) {
      res.end(JSON.stringify(endpoint.searchParams.get("input_run_id") === "second-run" ? secondMessages : []));
      return;
    }
    if (endpoint.pathname === "/api/sessions/second/turns") {
      res.end(JSON.stringify({ turns: [], next_before: null, current_mode: "executing" }));
      return;
    }
    if (req.url === "/api/sessions/second") { res.end(JSON.stringify({ id: "second", status: "running" })); return; }
    if (req.url === "/api/sessions/original") {
      res.end('{"id":"original","status":"interrupted"}');
      return;
    }
    res.end('{"ok":true}');
  });
  let acknowledgePanelSend;
  const io = new SocketIOServer(server, { cors: { origin: true, credentials: true } });
  io.on("connection", (client) => {
    client.on("session:subscribe", (_payload, ack) => ack({ ok: true }));
    client.on("chat:queue:list", (_payload, ack) => ack({ status: "ok" }));
    client.on("chat:append", (payload, ack) => {
      if (payload.session_id === "original") {
        acknowledgePanelSend = () => ack({ status: "ok" });
      } else {
        secondInputs.push(payload);
        ack({ status: "ok", delivery: { status: "accepted" } });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const wss = new wsServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url.startsWith("/api/browser/ws")) wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (s) => {
    socket = s;
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      wire.push(m);
      if (m.type === "auth")
        s.send(JSON.stringify({ type: "auth_ok", user: "test", user_id: "test" }));
      if (m.type === "register")
        for (const b of m.bindings)
          s.send(
            JSON.stringify({
              type: "bound",
              tab_id: b.tab_id,
              session_id: b.session_id,
            }),
          );
      if (m.type === "bind") {
        const previous = targets.get(m.session_id);
        if (previous !== undefined && previous !== m.tab_id) s.send(JSON.stringify({ type: "unbound", tab_id: previous }));
        targets.set(m.session_id, m.tab_id);
        s.send(
          JSON.stringify({
            type: "bound",
            tab_id: m.tab_id,
            session_id: m.session_id,
          }),
        );
      }
      if (m.type === "unbind") for (const [sid, id] of targets) if (id === m.tab_id) targets.delete(sid);
      if (m.type === "result") results.set(m.id, m);
      if (m.type === "ping") s.send('{"type":"pong"}');
    });
  });
  let context;
  try {
    const profile = await fs.mkdtemp(
      path.join(tmpdir(), "blade-takeover-profile-"),
    );
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      args: [
        "--disable-extensions-except=" + root + "/browser-extension",
        "--load-extension=" + root + "/browser-extension",
      ],
      viewport: { width: 1200, height: 800 },
    });
    let worker =
      context.serviceWorkers()[0] ||
      (await context.waitForEvent("serviceworker"));
    await worker.evaluate(async (url) => {
      await chrome.storage.local.set({
        serverUrl: url,
        apiKey: "test",
        clientId: "test",
        auth: { accessToken: "test" },
        authServerUrl: url,
      });
    }, url);
    const page = await context.newPage();
    await page.goto(url + "/page");
    await page.locator("#blade-bot-mini-dock").click();
    await page.locator(".blade-bot-composer").fill("核对目的地");
    await page.locator(".blade-bot-send").click();
    await expect
      .poll(
        async () =>
          await worker.evaluate(
            async () =>
              Object.values(
                (await chrome.storage.session.get("groupAssistantContexts"))
                  .groupAssistantContexts || {},
              )[0]?.sessionId,
          ),
      )
      .toBe("original");
    const getGroup = () =>
      worker.evaluate(
        async () =>
          Object.values(
            (await chrome.storage.session.get("groupAssistantContexts"))
              .groupAssistantContexts || {},
          )[0],
      );
    await expect.poll(() => Boolean(socket)).toBe(true);
    await expect
      .poll(() => requests.filter((x) => x.path.endsWith("/send")).length)
      .toBe(1);
    let seq = 0;
    const command = async (action, args = {}) => {
      const g = await getGroup();
      const id = String(++seq);
      socket.send(
        JSON.stringify({
          type: "execute",
          id,
          action,
          tab_id: g.activeTabId,
          args,
        }),
      );
      await expect.poll(() => results.has(id)).toBe(true);
      return results.get(id);
    };
    const box = await page.locator("#action").boundingBox();
    const click = await command("click", {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
    });
    assert.equal(click.ok, true, JSON.stringify(click));
    await expect(page.locator("#action")).toHaveText("已确认");
    assert.notEqual(
      (await getGroup()).controlPaused,
      true,
      "CDP click must not cause human takeover",
    );
    const sourceWindowId = await worker.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, (await getGroup()).activeTabId);
    const otherWindow = await worker.evaluate(() => chrome.windows.create({ url: "about:blank", focused: true }));
    const opened = await command("open", { url: url + "/page?agent" });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, opened.data.tab_id), sourceWindowId);
    await worker.evaluate(async (id) => chrome.windows.remove(id), otherWindow.id);
    await expect.poll(async () => (await getGroup()).tabIds.length).toBe(2);
    await expect.poll(() => targets.get("original")).toBe(opened.data.tab_id);
    const resultIndex = wire.findIndex((m) => m.type === "result" && m.id === String(seq));
    const bindIndex = wire.findIndex((m) => m.type === "bind" && m.tab_id === opened.data.tab_id);
    assert.ok(resultIndex >= 0 && bindIndex > resultIndex, "open must return before retargeting");
    await worker.evaluate(async (id) => chrome.tabs.remove(id), opened.data.tab_id);
    await expect.poll(async () => (await getGroup()).tabIds.length).toBe(1);
    await page.mouse.move(700, 400);
    await page.mouse.wheel(0, 150);
    await expect
      .poll(async () => Boolean((await getGroup()).controlPaused))
      .toBe(true);
    assert.equal((await command("scroll", { y: 300 })).code, "control_paused");
    await page.locator("#dest").fill("上海");
    await page.locator("#blade-bot-mini-dock").click();
    await page.locator(".blade-bot-toggle-control").click();
    await expect
      .poll(async () => Boolean((await getGroup()).controlPaused))
      .toBe(false);
    await expect
      .poll(() => requests.filter((x) => x.path.endsWith("/send")).length)
      .toBe(2);
    assert.equal(creates, 1);
    const resume = requests.filter((x) => x.path.endsWith("/send")).at(-1);
    assert.equal(resume.body.message, null);
  assert.equal(resume.body.resume_browser, true);
  assert.equal(resume.path, "/api/browser-extension/sessions/original/send");
    assert.ok(resume.body.browser_safety_context.includes("上海"));
    assert.ok(!resume.body.browser_safety_context.includes("secret-password"));
    await command("click", { x: 160, y: 90 });
    const key = await command("key", { key: "Escape" });
    assert.equal(key.ok, true, JSON.stringify(key));
    assert.notEqual((await getGroup()).controlPaused, true);
    // Side-panel follow-ups use the same background gate, even if the panel
    // closes before the Socket.IO acknowledgement arrives.
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${new URL(worker.url()).host}/dist/sidepanel.react.html`);
    await page.bringToFront();
    const stopsBeforePanel = requests.filter((r) => r.path.endsWith("/stop")).length;
    const panelSend = panel.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); return chrome.runtime.sendMessage({ tabId: tab.id, windowId: tab.windowId, type: "sidepanel:command", event: "chat:append", payload: { session_id: "original", message: "继续核对", queue_when_running: true } }); }).catch(() => null);
    await expect.poll(() => Boolean(acknowledgePanelSend)).toBe(true);
    await panel.close();
    await panelSend;
    await page.mouse.wheel(0, 100);
    await expect.poll(() => requests.filter((r) => r.path.endsWith("/stop")).length).toBe(stopsBeforePanel + 1);
    acknowledgePanelSend();
    await expect.poll(() => requests.filter((r) => r.path.endsWith("/stop")).length).toBe(stopsBeforePanel + 2);
    await page.mouse.wheel(0, 100);
    await expect
      .poll(async () => Boolean((await getGroup()).controlPaused))
      .toBe(true);
    await page.reload();
    await expect(page.locator("#blade-bot-mini-dock")).toContainText("你正在操作");
    const previousSocket = socket;
    previousSocket.close();
    await expect.poll(() => socket !== previousSocket).toBe(true);
    assert.equal((await command("scroll", { y: 300 })).code, "control_paused");
    await page.locator("#blade-bot-mini-dock").click();
    if (process.env.TAKEOVER_SCREENSHOT)
      await page.screenshot({
        path: process.env.TAKEOVER_SCREENSHOT,
        animations: "disabled",
      });
    assert.equal((await getGroup()).sessionId, "original");
    const original = await getGroup();
    const nativeTab = (page) => worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url), page.url());
    const scopes = () => worker.evaluate(async () => (await chrome.storage.session.get("groupAssistantContexts")).groupAssistantContexts);
    // Chrome can give a toolbar/menu new tab an opener without making it a
    // page-created navigation target. An opener alone must not share a task.
    const blankEvent = context.waitForEvent("page");
    const blankTab = await worker.evaluate(async (openerTabId) => chrome.tabs.create({ openerTabId }), original.activeTabId);
    const blank = await blankEvent;
    await blank.goto(url + "/page?manual-new-tab");
    await expect(blank.locator("#blade-bot-mini-dock")).toBeVisible();
    assert.equal((await nativeTab(blank)).groupId, -1, "ordinary new tab with an opener must stay outside the task");
    assert.equal(await worker.evaluate(async (id) => (await chrome.storage.session.get("bindings")).bindings[id], blankTab.id), undefined);
    await worker.evaluate(async ({ tabId, groupId }) => chrome.tabs.group({ tabIds: tabId, groupId }), { tabId: blankTab.id, groupId: original.groupId });
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(2);
    await expect(blank.locator("#blade-bot-mini-dock")).toContainText("你正在操作");
    await blank.close();
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(1);
    const popupEvent = context.waitForEvent("page");
    await page.evaluate(() => { window.taskPopup = window.open("about:blank"); });
    const popup = await popupEvent;
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(2);
    await page.evaluate((url) => { window.taskPopup.location.href = url; }, url + "/page?delayed-popup");
    await popup.waitForURL(url + "/page?delayed-popup");
    await expect(popup.locator("#blade-bot-mini-dock")).toContainText("你正在操作");
    assert.equal((await nativeTab(popup)).groupId, original.groupId);
    await popup.close();
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(1);
    await expect(page.locator(".blade-bot-scope-summary")).toContainText("核对目的地 · 1 个标签");
    assert.equal(await worker.evaluate(async (id) => (await chrome.tabGroups.get(id)).title, original.groupId), "核对目的地");
    const childEvent = context.waitForEvent("page");
    await page.locator("#child").click();
    const child = await childEvent; await child.waitForLoadState();
    const childTab = await nativeTab(child);
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(2);
    assert.equal((await nativeTab(child)).groupId, original.groupId);
    await expect(child.locator("#blade-bot-mini-dock")).toContainText("你正在操作");
    await child.locator("#child").evaluate((a) => { a.href = "/page?grandchild"; });
    const grandEvent = context.waitForEvent("page");
    await child.locator("#child").click();
    const grand = await grandEvent; await grand.waitForLoadState();
    const grandTab = await nativeTab(grand);
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(3);
    assert.equal((await nativeTab(grand)).groupId, original.groupId);
    if (process.env.TASK_GROUP_SCREENSHOT) {
      await page.locator(".blade-bot-scope-summary").click();
      await page.screenshot({ path: process.env.TASK_GROUP_SCREENSHOT, animations: "disabled" });
      await page.locator(".blade-bot-scope-summary").click();
    }
    const independentEvent = context.waitForEvent("page");
    await worker.evaluate(async (url) => chrome.tabs.create({ url }), url + "/page?independent");
    const independent = await independentEvent; await independent.waitForLoadState();
    const independentTab = await nativeTab(independent);
    assert.equal(independentTab.groupId, -1);
    await worker.evaluate(async ({ tabId, groupId }) => chrome.tabs.group({ tabIds: tabId, groupId }), { tabId: independentTab.id, groupId: original.groupId });
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(4);
    await expect(independent.locator("#blade-bot-mini-dock")).toContainText("你正在操作");
    await worker.evaluate(async (id) => chrome.tabs.ungroup(id), independentTab.id);
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(3);
    assert.equal(await worker.evaluate(async (id) => (await chrome.storage.session.get("bindings")).bindings[id], independentTab.id), undefined);
    await independent.locator("#blade-bot-mini-dock").click();
    await independent.locator(".blade-bot-composer").fill("第二项任务");
    await independent.locator(".blade-bot-send").click();
    await expect.poll(async () => Object.values(await scopes()).some((g) => g.sessionId === "second")).toBe(true);
    const second = Object.values(await scopes()).find((g) => g.sessionId === "second");
    await worker.evaluate(async ({ id, groupId }) => chrome.tabs.group({ tabIds: id, groupId }), { id: childTab.id, groupId: second.groupId });
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(2);
    await expect.poll(async () => (await scopes())[second.groupId]?.tabIds.length).toBe(2);
    assert.equal(await worker.evaluate(async (id) => (await chrome.storage.session.get("bindings")).bindings[id], childTab.id), "second");
    await expect.poll(() => secondInputs.length).toBe(1);
    secondMessages = [{ id: "ask-message", kind: "message", input_run_id: "second-run", message: {
      role: "assistant", tool_calls: [{ id: "confirm-next", function: {
        name: "AskUserQuestion", arguments: JSON.stringify({ questions: [{ question: "继续核对？", header: "确认", options: [{ label: "继续", description: "继续核对" }, { label: "取消", description: "稍后处理" }] }] }),
      } }],
    } }];
    secondRunResult = { kind: "run_end", run_id: "second-run", status: "waiting_for_input" };
    await expect(independent.locator("#blade-bot-askuser")).toContainText("继续核对", { timeout: 10000 });
    await independent.close();
    await expect.poll(async () => (await scopes())[second.groupId]?.tabIds).toEqual([childTab.id]);
    await expect(child.locator("#blade-bot-askuser")).toContainText("继续核对", { timeout: 10000 });
    await child.locator("#blade-bot-askuser").getByRole("button", { name: /继续核对/ }).click();
    await child.locator(".blade-bot-ask-confirm").click();
    await expect.poll(() => secondInputs.length).toBe(2);
    assert.equal(secondInputs[1].options.askuser_answer.tool_call_id, "confirm-next");
    secondRunResult = { kind: "run_end", run_id: "second-run", status: "completed", output: "核对完成" };
    await expect(child.locator("#blade-bot-mini-dock")).toContainText("已完成", { timeout: 10000 });
    assert.ok(requests.some((r) => r.path === "/api/sessions/second/messages?input_run_id=second-run"));
    assert.ok(!requests.some((r) => r.path === "/api/sessions/second/messages"));

    await grand.close();
    await expect.poll(async () => (await scopes())[original.groupId]?.tabIds.length).toBe(1);
    await expect.poll(() => targets.get("original")).toBe(original.tabIds[0]);
    await worker.evaluate(async (id) => chrome.tabGroups.update(id, { title: "出差核对" }), original.groupId);
    await expect(page.locator(".blade-bot-scope-summary")).toContainText("出差核对 · 1 个标签");
    await page.locator(".blade-bot-scope-summary").click();
    await expect(page.locator(".blade-bot-scope-members")).toContainText("出差申请");
    await page.locator(".blade-bot-end").click();
    await expect.poll(async () => (await scopes())[original.groupId]).toBeUndefined();
    await expect.poll(async () => (await nativeTab(page)).groupId).toBe(-1);
    await expect(page.locator("h1")).toHaveText("出差申请");
    assert.equal(creates, 2);
    assert.equal(requests.some((r) => r.path.includes("delete")), false);
    socket.send(JSON.stringify({ type: "execute", id: "initial-open", action: "open", args: { url: url + "/page?initial" } }));
    await expect.poll(() => results.has("initial-open")).toBe(true);
    const initial = results.get("initial-open");
    assert.equal(initial.ok, true);
    socket.send(JSON.stringify({ type: "bound", tab_id: initial.data.tab_id, session_id: "external" }));
    await expect.poll(async () => Object.values(await scopes()).some((g) => g.sessionId === "external")).toBe(true);


  } finally {
    if (context) await context.close();
    wss.close();
    io.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
