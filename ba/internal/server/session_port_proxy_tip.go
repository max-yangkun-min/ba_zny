package server

// previewTipScript is the notice a sandbox preview carries: the environment
// shuts down when nobody uses it, and the user has to restart it from the
// session. Copied byte for byte from _PREVIEW_TIP_SCRIPT in
// server/src/blade_agent/server/routes/session_port_proxy.py — the marker
// attribute is what makes injection idempotent, so the two must not drift.
const previewTipScript = `<script data-blade-preview-tip="1">
(function () {
  var key = "blade-preview-tip-dismissed:" + location.origin + location.pathname;
  var cooldown = 30 * 60 * 1000;
  try { var dismissed = Number(sessionStorage.getItem(key)); if (dismissed && Date.now() - dismissed < cooldown) return; } catch (e) {}
  var tip = document.createElement("div");
  tip.setAttribute("data-blade-preview-tip", "1");
  tip.style.cssText = 'position:fixed;z-index:2147483647;left:50%;bottom:24px;transform:translateX(-50%);max-width:min(680px,calc(100vw - 32px));box-sizing:border-box;padding:14px 18px;border-radius:10px;background:#202124;color:#fff;box-shadow:0 4px 18px rgba(0,0,0,.24);font:14px/1.6 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;gap:16px;';
  var message = document.createElement("span");
  message.textContent = "当前页面是软件工厂预览环境，预览服务长时间无人使用会关闭。需要在会话中重新启动。如果需要持久化请发布正式地址。";
  message.style.cssText = "flex:1";
  var button = document.createElement("button");
  button.type = "button";
  button.textContent = "我知道了";
  button.style.cssText = "flex:none;border:0;border-radius:6px;padding:6px 10px;background:#fff;color:#202124;cursor:pointer;font:inherit;white-space:nowrap";
  tip.appendChild(message);
  tip.appendChild(button);
  document.body.appendChild(tip);
  var close = function () { try { sessionStorage.setItem(key, String(Date.now())); } catch (e) {} tip.remove(); };
  button.addEventListener("click", close);
  window.setTimeout(close, 10000);
}());
</script>`
