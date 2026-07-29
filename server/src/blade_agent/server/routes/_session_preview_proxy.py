"""Preview proxy for session web apps.

The proxy keeps running-page previews on the Blade backend origin and injects a
small element-selection bridge into HTML responses. This covers apps generated
outside the official templates, such as a plain ``index.html`` with CSS/JS.
"""

from __future__ import annotations

import mimetypes
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping

from fastapi import HTTPException, Request
from fastapi.responses import Response

_TIMEOUT_SECONDS = 8
_TOKEN_QUERY_KEYS = {"token", "access_token"}
_HTML_MIME_TYPES = {"text/html", "application/xhtml+xml"}

_PAGE_SELECTION_BRIDGE = r"""
<script>
(() => {
  if (window.__bladePreviewSelectionBridgeInstalled) return;
  window.__bladePreviewSelectionBridgeInstalled = true;
  let active = false;
  let requestId = "";
  let overlay = null;
  let tip = null;
  const send = (action, payload = {}) => window.parent.postMessage({
    __bladeBridge: true,
    direction: "agent-to-host",
    action,
    payload: { requestId, ...payload },
  }, "*");
  const textOf = (el) => String((el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 1000);
  const attrsOf = (el) => {
    const attrs = {};
    for (const attr of Array.from(el.attributes || [])) attrs[attr.name] = String(attr.value || "").slice(0, 500);
    return attrs;
  };
  const roleOf = (el) => el.getAttribute("role") || ({ A: "link", BUTTON: "button", IMG: "img", INPUT: "textbox", TEXTAREA: "textbox", TABLE: "table" }[el.tagName]) || (/^H[1-6]$/.test(el.tagName) ? "heading" : undefined);
  const nameOf = (el) => el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") || textOf(el).slice(0, 160) || undefined;
  const esc = (value) => window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
      const tag = cur.tagName.toLowerCase();
      const id = cur.getAttribute("id");
      const bladeId = cur.getAttribute("data-blade-id");
      if (id) { parts.unshift(`${tag}#${esc(id)}`); break; }
      if (bladeId) { parts.unshift(`${tag}[data-blade-id="${String(bladeId).replace(/"/g, '\\"')}"]`); break; }
      let index = 1;
      let sibling = cur.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === cur.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(`${tag}:nth-of-type(${index})`);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  };
  const xpathOf = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      let index = 1;
      let sibling = cur.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === cur.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(`${cur.tagName.toLowerCase()}[${index}]`);
      cur = cur.parentElement;
    }
    return `/${parts.join("/")}`;
  };
  const summary = (el) => el ? `${el.tagName.toLowerCase()}${nameOf(el) ? `「${nameOf(el)}」` : ""}` : undefined;
  const selectorsOf = (el, attrs, text, name) => [
    attrs["data-blade-id"] && { kind: "data-blade-id", value: attrs["data-blade-id"], confidence: "high" },
    (attrs["data-testid"] || attrs["data-cy"]) && { kind: "data-testid", value: attrs["data-testid"] || attrs["data-cy"], confidence: "high" },
    attrs.id && { kind: "id", value: attrs.id, confidence: "high" },
    name && { kind: "aria", value: name, confidence: "medium" },
    text && text.length <= 120 && { kind: "text", value: text, confidence: "medium" },
    { kind: "css", value: cssPath(el), confidence: "low" },
    { kind: "xpath", value: xpathOf(el), confidence: "low" },
  ].filter(Boolean);
  const collect = (el) => {
    const rect = el.getBoundingClientRect();
    const attrs = attrsOf(el);
    const visibleText = textOf(el);
    const accessibleName = nameOf(el);
    const style = window.getComputedStyle(el);
    return {
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      visibleText,
      accessibleName,
      attributes: attrs,
      selectors: selectorsOf(el, attrs, visibleText, accessibleName),
      domPath: cssPath(el),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      style: { display: style.display, position: style.position, color: style.color, backgroundColor: style.backgroundColor, fontSize: style.fontSize, fontWeight: style.fontWeight, margin: style.margin, padding: style.padding },
      viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 },
      surroundings: { parentSummary: summary(el.parentElement), childrenSummary: Array.from(el.children || []).slice(0, 5).map(summary).filter(Boolean), previousSiblings: [summary(el.previousElementSibling)].filter(Boolean), nextSiblings: [summary(el.nextElementSibling)].filter(Boolean) },
    };
  };
  const DRAG_THRESHOLD = 8;
  const GROUP_ITEM_LIMIT = 16;
  let startPoint = null;
  let startTarget = null;
  let dragging = false;
  const rectFromPoints = (start, end) => {
    const left = Math.min(start.x, end.x);
    const top = Math.min(start.y, end.y);
    const right = Math.max(start.x, end.x);
    const bottom = Math.max(start.y, end.y);
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };
  const rectFromDom = (rect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
  const rectForPayload = (rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  const intersectionArea = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  const centerInside = (rect, area) => {
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;
  };
  const ignored = (el) => ["html", "body", "script", "style", "link", "meta", "title", "svg", "path"].includes(el.tagName.toLowerCase());
  const visible = (el, rect) => {
    if (rect.width < 4 || rect.height < 4) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0.01;
  };
  const meaningful = (el) => {
    const tag = el.tagName.toLowerCase();
    if (roleOf(el)) return true;
    if (el.getAttribute("data-blade-id") || el.getAttribute("data-testid") || el.id) return true;
    if (/^h[1-6]$/.test(tag)) return true;
    if (["button", "a", "input", "textarea", "select", "img", "li", "td", "th", "tr", "label"].includes(tag)) return true;
    if (["article", "section", "nav", "header", "footer", "main", "form", "p"].includes(tag)) return textOf(el).length > 0;
    return false;
  };
  const scoreCandidate = (el, selectionRect) => {
    const domRect = el.getBoundingClientRect();
    if (!visible(el, domRect)) return 0;
    const rect = rectFromDom(domRect);
    const overlap = intersectionArea(rect, selectionRect);
    if (overlap <= 0) return 0;
    const elementArea = Math.max(rect.width * rect.height, 1);
    const selectionArea = Math.max(selectionRect.width * selectionRect.height, 1);
    const overlapRatio = overlap / Math.min(elementArea, selectionArea);
    if (!centerInside(rect, selectionRect) && overlapRatio < 0.35) return 0;
    return overlapRatio + Math.min(textOf(el).length / 120, 1);
  };
  const groupCandidates = (selectionRect) => {
    const candidates = Array.from(document.body.querySelectorAll("*"))
      .filter((el) => !ignored(el) && meaningful(el))
      .map((el) => ({ el, score: scoreCandidate(el, selectionRect) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.el);
    return candidates
      .filter((el) => !candidates.some((other) => other !== el && el.contains(other)))
      .slice(0, GROUP_ITEM_LIMIT);
  };
  const commonAncestor = (elements) => {
    if (!elements.length) return null;
    let ancestor = elements[0];
    while (ancestor) {
      if (elements.every((el) => ancestor.contains(el))) return ancestor;
      ancestor = ancestor.parentElement;
    }
    return elements[0];
  };
  const groupItem = (el) => {
    const item = collect(el);
    return {
      label: summary(el),
      tag: item.tag,
      role: item.role,
      visibleText: item.visibleText && item.visibleText.slice(0, 240),
      accessibleName: item.accessibleName,
      selectors: item.selectors,
      domPath: item.domPath,
      rect: item.rect,
    };
  };
  const collectGroup = (selectionRect) => {
    const elements = groupCandidates(selectionRect);
    if (elements.length < 2) return null;
    const ancestor = commonAncestor(elements);
    const screenshotElement = ancestor && !["html", "body"].includes(ancestor.tagName.toLowerCase()) ? ancestor : (elements[0].parentElement || elements[0]);
    const payload = collect(screenshotElement);
    const items = elements.map(groupItem);
    payload.selectionMode = "group";
    payload.groupLabel = `${items.length} 个界面内容`;
    payload.groupCount = items.length;
    payload.groupItems = items;
    payload.visibleText = items.map((item) => item.visibleText || item.accessibleName || item.label || item.tag).filter(Boolean).join("\n").slice(0, 1200);
    payload.accessibleName = payload.groupLabel;
    payload.rect = rectForPayload(selectionRect);
    payload.surroundings = { ...payload.surroundings, childrenSummary: items.map((item) => item.label || item.tag).filter(Boolean).slice(0, GROUP_ITEM_LIMIT) };
    return { element: screenshotElement, payload };
  };
  const ensureOverlay = () => {
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,.14);border-radius:6px;box-shadow:0 0 0 9999px rgba(15,23,42,.08);display:none;";
      document.documentElement.appendChild(overlay);
    }
    if (!tip) {
      tip = document.createElement("div");
      tip.textContent = "点击选择单个内容，拖拽框选一组内容，按 Esc 取消";
      tip.style.cssText = "position:fixed;z-index:2147483647;left:12px;top:12px;padding:6px 10px;border-radius:999px;background:#0f172a;color:#fff;font:12px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;pointer-events:none;";
      document.documentElement.appendChild(tip);
    }
  };
  const hideOverlay = () => { if (overlay) overlay.style.display = "none"; if (tip) tip.remove(); tip = null; };
  const targetOf = (event) => event.target && event.target.nodeType === 1 ? event.target : null;
  const updateOverlayRect = (rect, label) => {
    ensureOverlay();
    overlay.style.display = "block";
    overlay.style.left = `${rect.left}px`;
    overlay.style.top = `${rect.top}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
    if (tip && label) tip.textContent = label;
  };
  const updateOverlayElement = (el) => updateOverlayRect(rectFromDom(el.getBoundingClientRect()));
  const sendSelected = (el, payload) => {
    send("blade:pageElementSelected", {
      page: { url: window.location.href, title: document.title || "页面预览", path: window.location.pathname + window.location.search + window.location.hash },
      selection: payload,
    });
    stop();
  };
  const onPointerDown = (event) => {
    if (!active) return;
    const el = targetOf(event);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    startPoint = { x: event.clientX, y: event.clientY };
    startTarget = el;
    dragging = false;
    updateOverlayElement(el);
  };
  const onPointerMove = (event) => {
    if (!active) return;
    if (!startPoint) {
      const el = targetOf(event);
      if (el) updateOverlayElement(el);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const rect = rectFromPoints(startPoint, { x: event.clientX, y: event.clientY });
    dragging = dragging || rect.width > DRAG_THRESHOLD || rect.height > DRAG_THRESHOLD;
    if (dragging) {
      const count = groupCandidates(rect).length;
      updateOverlayRect(rect, count ? `已框选 ${count} 个内容，松开鼠标加入上下文` : "继续拖拽框选内容，松开鼠标完成");
    } else if (startTarget) {
      updateOverlayElement(startTarget);
    }
  };
  const onPointerUp = (event) => {
    if (!active || !startPoint) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = rectFromPoints(startPoint, { x: event.clientX, y: event.clientY });
    if (dragging && rect.width > DRAG_THRESHOLD && rect.height > DRAG_THRESHOLD) {
      const group = collectGroup(rect);
      if (group) {
        sendSelected(group.element, group.payload);
        return;
      }
    }
    const el = targetOf(event) || startTarget;
    if (!el) return;
    const payload = collect(el);
    payload.selectionMode = "single";
    sendSelected(el, payload);
  };
  const stop = () => {
    active = false;
    startPoint = null;
    startTarget = null;
    dragging = false;
    hideOverlay();
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
  };
  function onClick(event) {
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function onKeyDown(event) {
    if (event.key !== "Escape") return;
    send("blade:pageElementSelectionCancelled", {});
    stop();
  }
  const start = (nextRequestId) => {
    requestId = String(nextRequestId || "");
    active = true;
    ensureOverlay();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    send("blade:pageElementSelectionReady", {});
  };
  window.addEventListener("message", (event) => {
    const data = event.data || {};
    if (!data.__bladeBridge || data.direction !== "host-to-agent") return;
    if (data.action === "blade:startPageElementSelection") start(data.payload && data.payload.requestId);
    if (data.action === "blade:cancelPageElementSelection") stop();
  });
  send("blade:pageElementSelectionReady", { requestId: "" });
})();
</script>
"""


def _is_html_content_type(content_type: str) -> bool:
    return content_type.split(";", 1)[0].strip().lower() in _HTML_MIME_TYPES


def preview_requires_proxy(
    headers: Mapping[str, str],
    *,
    parent_origin: str | None,
    target_origin: str,
) -> bool:
    """Return whether upstream embedding headers block the Blade preview origin."""
    frame_options = headers.get("x-frame-options", "").strip().lower()
    if frame_options == "deny":
        return True
    if frame_options == "sameorigin":
        return parent_origin != target_origin
    if frame_options.startswith("allow-from "):
        allowed_origin = frame_options.removeprefix("allow-from ").strip().rstrip("/")
        return not parent_origin or allowed_origin != parent_origin.lower().rstrip("/")
    if frame_options:
        return True

    content_security_policy = headers.get("content-security-policy", "")
    frame_ancestors = next(
        (
            directive.split()
            for directive in content_security_policy.split(";")
            if directive.strip().lower().startswith("frame-ancestors ")
        ),
        None,
    )
    if not frame_ancestors:
        return False

    sources = [source.lower().rstrip("/") for source in frame_ancestors[1:]]
    if "*" in sources:
        return False
    if not parent_origin:
        return True

    normalized_parent = parent_origin.lower().rstrip("/")
    if normalized_parent in sources:
        return False
    if "'self'" in sources and normalized_parent == target_origin.lower().rstrip("/"):
        return False
    parent_scheme = urllib.parse.urlparse(normalized_parent).scheme
    if f"{parent_scheme}:" in sources:
        return False
    return True


def inject_preview_selection_bridge(content: str) -> str:
    if "__bladePreviewSelectionBridgeInstalled" in content:
        return content
    body_close = content.lower().rfind("</body>")
    if body_close >= 0:
        return f"{content[:body_close]}{_PAGE_SELECTION_BRIDGE}{content[body_close:]}"
    return f"{content}{_PAGE_SELECTION_BRIDGE}"


def build_preview_proxy_target(host_port: int, proxy_path: str, request: Request) -> str:
    path = "/" + proxy_path.lstrip("/")
    query_items = [
        (key, value)
        for key, value in request.query_params.multi_items()
        if key not in _TOKEN_QUERY_KEYS
    ]
    query = urllib.parse.urlencode(query_items, doseq=True)
    return f"http://127.0.0.1:{host_port}{path}{'?' + query if query else ''}"


def session_preview_proxy_response(host_port: int, proxy_path: str, request: Request) -> Response:
    target = build_preview_proxy_target(host_port, proxy_path, request)
    headers = {"User-Agent": request.headers.get("user-agent", "Blade Preview Proxy")}
    if accept := request.headers.get("accept"):
        headers["Accept"] = accept
    try:
        upstream_request = urllib.request.Request(target, headers=headers, method=request.method)
        with urllib.request.urlopen(upstream_request, timeout=_TIMEOUT_SECONDS) as upstream:
            status_code = upstream.status
            content_type = upstream.headers.get("content-type") or ""
            body = b"" if request.method == "HEAD" else upstream.read()
    except urllib.error.HTTPError as exc:
        status_code = exc.code
        content_type = exc.headers.get("content-type") or "text/plain"
        body = b"" if request.method == "HEAD" else exc.read()
    except Exception as exc:
        raise HTTPException(502, f"页面预览暂时不可访问：{exc}") from exc

    if not content_type:
        guessed, _ = mimetypes.guess_type(proxy_path)
        content_type = guessed or "application/octet-stream"
    headers_out = {"Cache-Control": "no-cache"}
    if _is_html_content_type(content_type) and request.method != "HEAD":
        charset = "utf-8"
        for part in content_type.split(";")[1:]:
            key, _, value = part.strip().partition("=")
            if key.lower() == "charset" and value:
                charset = value.strip()
        text = body.decode(charset, errors="replace")
        body = inject_preview_selection_bridge(text).encode(charset, errors="replace")
    return Response(
        content=body,
        status_code=status_code,
        media_type=content_type.split(";", 1)[0].strip() or None,
        headers=headers_out,
    )
