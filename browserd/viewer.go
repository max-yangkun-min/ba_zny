// viewer.go：内嵌的极简调试镜像页（GET /viewer）。
//
// 定位：开发/联调工具，不是产品 UI——产品消费方是前端「电脑」面板（经后端 WS 代理）。
// 有它就能在浏览器里直接看帧流、验证输入注入，无需先搭前端。
// 同源加载 → WS 的 Origin 校验天然通过。
package main

import "net/http"

func Viewer(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(viewerHTML))
}

const viewerHTML = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>browserd 调试镜像</title>
<style>
  body { margin:0; background:#111; color:#ccc; font:13px/1.4 system-ui,sans-serif; }
  #bar { display:flex; gap:8px; padding:8px; background:#1c1c1c; align-items:center; }
  #url { flex:1; padding:6px 10px; background:#2a2a2a; border:1px solid #444; color:#eee; border-radius:4px; }
  button { padding:6px 12px; background:#333; border:1px solid #555; color:#eee; border-radius:4px; cursor:pointer; }
  #stat { color:#8a8; min-width:120px; text-align:right; }
  #stage { display:flex; justify-content:center; padding:8px; }
  #screen { max-width:100%; outline:none; cursor:crosshair; background:#000; }
</style>
</head>
<body>
<div id="bar">
  <button id="reload">⟳</button>
  <input id="url" placeholder="输入网址后回车，如 http://127.0.0.1:5173">
  <span id="stat">连接中…</span>
</div>
<div id="stage"><img id="screen" tabindex="0" alt="镜像画面"></div>
<script>
"use strict";
var img = document.getElementById("screen");
var stat = document.getElementById("stat");
var urlBox = document.getElementById("url");
var frameW = 1280, frameH = 800, frames = 0;
var proto = location.protocol === "https:" ? "wss://" : "ws://";
var ws = new WebSocket(proto + location.host + "/stream?control=1&auto=1");
ws.binaryType = "arraybuffer";

ws.onopen = function () { stat.textContent = "已连接"; };
ws.onclose = function () { stat.textContent = "连接断开"; };
ws.onmessage = function (e) {
  if (typeof e.data === "string") {
    var m = JSON.parse(e.data);
    if (m.type === "level") stat.textContent = "画质:" + m.name;
    if (m.type === "error") stat.textContent = "错误: " + m.msg;
    return;
  }
  var dv = new DataView(e.data);
  var w = dv.getUint16(0, true), h = dv.getUint16(2, true), seq = dv.getUint16(4, true);
  frameW = w; frameH = h; frames++;
  var url = URL.createObjectURL(new Blob([e.data.slice(6)], { type: "image/jpeg" }));
  img.onload = function () { URL.revokeObjectURL(url); };
  img.src = url;
  ws.send(JSON.stringify({ type: "ack", n: seq }));
};

function send(o) { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }
function xy(ev) {
  var r = img.getBoundingClientRect();
  return { x: (ev.clientX - r.left) * frameW / r.width, y: (ev.clientY - r.top) * frameH / r.height };
}
img.addEventListener("mousedown", function (ev) {
  img.focus(); ev.preventDefault();
  var p = xy(ev); send({ type: "mouse", sub: "down", x: p.x, y: p.y, button: "left", buttons: 1 });
});
img.addEventListener("mouseup", function (ev) {
  var p = xy(ev); send({ type: "mouse", sub: "up", x: p.x, y: p.y, button: "left", buttons: 0 });
});
var lastMove = 0;
img.addEventListener("mousemove", function (ev) {
  var now = Date.now(); if (now - lastMove < 40) return; lastMove = now;
  var p = xy(ev); send({ type: "mouse", sub: "move", x: p.x, y: p.y, buttons: ev.buttons });
});
img.addEventListener("wheel", function (ev) {
  ev.preventDefault();
  var p = xy(ev); send({ type: "wheel", x: p.x, y: p.y, deltaX: ev.deltaX, deltaY: ev.deltaY });
}, { passive: false });
img.addEventListener("keydown", function (ev) {
  ev.preventDefault();
  if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey) { send({ type: "key", sub: "char", text: ev.key }); return; }
  send({ type: "key", sub: "down", key: ev.key });
  send({ type: "key", sub: "up", key: ev.key });
});
urlBox.addEventListener("keydown", function (ev) {
  if (ev.key !== "Enter") return;
  var u = urlBox.value.trim();
  if (u && u.indexOf("http") !== 0) u = "http://" + u;
  if (u) send({ type: "nav", url: u });
});
document.getElementById("reload").onclick = function () { location.reload(); };
</script>
</body>
</html>
`
