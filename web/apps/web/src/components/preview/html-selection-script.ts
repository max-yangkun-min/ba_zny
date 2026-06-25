export interface HtmlSelectionBridgeMeta {
  fileKey: string
}

const SCREENSHOT_DATA_URL_LIMIT = 900_000

export const BRIDGE_SCRIPT_BODY = String.raw`
(function () {
  if (window.__bladeHtmlSelectionBridgeInstalled) return;
  window.__bladeHtmlSelectionBridgeInstalled = true;

  var meta = window.__bladeHtmlSelectionMeta || {};
  var active = false;
  var requestId = "";
  var overlay = null;
  var tip = null;

  function send(type, payload) {
    window.parent.postMessage(Object.assign({
      __bladeHtmlPreview: true,
      type: type,
      requestId: requestId,
      fileKey: String(meta.fileKey || "")
    }, payload || {}), "*");
  }

  function textOf(element) {
    return String((element.innerText || element.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 1000);
  }

  function attrMap(element) {
    var attrs = {};
    for (var i = 0; i < element.attributes.length; i += 1) {
      var attr = element.attributes[i];
      attrs[attr.name] = String(attr.value || "").slice(0, 500);
    }
    return attrs;
  }

  function roleOf(element) {
    var explicit = element.getAttribute("role");
    if (explicit) return explicit;
    var tag = element.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return "link";
    if (tag === "input" || tag === "textarea") return "textbox";
    if (tag === "table") return "table";
    if (tag === "img") return "img";
    if (/^h[1-6]$/.test(tag)) return "heading";
    return undefined;
  }

  function accessibleNameOf(element) {
    return element.getAttribute("aria-label") ||
      element.getAttribute("alt") ||
      element.getAttribute("title") ||
      element.getAttribute("placeholder") ||
      textOf(element).slice(0, 160) ||
      undefined;
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function cssPath(element) {
    var parts = [];
    var current = element;
    while (current && current.nodeType === 1 && current !== document.body && current !== document.documentElement) {
      var tag = current.tagName.toLowerCase();
      var id = current.getAttribute("id");
      if (id) {
        parts.unshift(tag + "#" + cssEscape(id));
        break;
      }
      var bladeId = current.getAttribute("data-blade-id");
      if (bladeId) {
        parts.unshift(tag + "[data-blade-id=\"" + bladeId.replace(/"/g, "\\\"") + "\"]");
        break;
      }
      var index = 1;
      var sibling = current.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === current.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(tag + ":nth-of-type(" + index + ")");
      current = current.parentElement;
    }
    return parts.join(" > ");
  }

  function xpathOf(element) {
    var parts = [];
    var current = element;
    while (current && current.nodeType === 1) {
      var tag = current.tagName.toLowerCase();
      var index = 1;
      var sibling = current.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === current.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(tag + "[" + index + "]");
      current = current.parentElement;
    }
    return "/" + parts.join("/");
  }

  function selectorsOf(element, attrs, visibleText, name) {
    var selectors = [];
    function add(kind, value, confidence) {
      if (!value) return;
      selectors.push({ kind: kind, value: String(value).slice(0, 240), confidence: confidence });
    }
    add("data-blade-id", attrs["data-blade-id"], "high");
    add("data-testid", attrs["data-testid"] || attrs["data-cy"], "high");
    add("id", attrs.id, "high");
    add("aria", name, "medium");
    add("text", visibleText && visibleText.length <= 120 ? visibleText : "", "medium");
    add("css", cssPath(element), "low");
    add("xpath", xpathOf(element), "low");
    return selectors;
  }

  function summary(element) {
    if (!element) return undefined;
    var tag = element.tagName ? element.tagName.toLowerCase() : "";
    var name = accessibleNameOf(element) || textOf(element).slice(0, 80);
    return name ? tag + "「" + name + "」" : tag;
  }

  function inlineComputedStyles(source, target) {
    if (!source || !target || source.nodeType !== 1 || target.nodeType !== 1) return;
    var computed = window.getComputedStyle(source);
    var properties = [
      "box-sizing", "display", "position", "width", "height", "min-width", "min-height", "max-width", "max-height",
      "margin", "padding", "border", "border-radius", "background", "background-color", "color", "font", "font-family",
      "font-size", "font-weight", "line-height", "letter-spacing", "text-align", "text-decoration", "white-space",
      "overflow", "box-shadow", "opacity", "transform", "gap", "align-items", "justify-content", "flex-direction",
      "grid-template-columns", "grid-template-rows"
    ];
    for (var i = 0; i < properties.length; i += 1) {
      var property = properties[i];
      var value = computed.getPropertyValue(property);
      if (value) target.style.setProperty(property, value);
    }
    var sourceChildren = source.children || [];
    var targetChildren = target.children || [];
    for (var childIndex = 0; childIndex < sourceChildren.length; childIndex += 1) {
      inlineComputedStyles(sourceChildren[childIndex], targetChildren[childIndex]);
    }
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      image.onload = function () {
        resolve(image);
      };
      image.onerror = function () {
        reject(new Error("image_load_failed"));
      };
      image.src = src;
    });
  }

  async function drawSvgScreenshot(svg, width, height, scale, src, revoke) {
    try {
      var image = await loadImage(src);
      var canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(width * scale));
      canvas.height = Math.max(1, Math.ceil(height * scale));
      var context = canvas.getContext("2d");
      if (!context) return { reason: "canvas_context_unavailable" };
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      var dataUrl = canvas.toDataURL("image/png");
      if (dataUrl.length > ${SCREENSHOT_DATA_URL_LIMIT}) return { reason: "image_too_large" };
      return { dataUrl: dataUrl };
    } catch (error) {
      var message = error && error.message ? String(error.message) : String(error || "unknown_error");
      return { reason: message.indexOf("tainted") >= 0 ? "canvas_tainted" : message };
    } finally {
      if (revoke) revoke();
    }
  }

  async function elementScreenshot(element) {
      try {
        var rect = element.getBoundingClientRect();
        var width = Math.max(1, Math.ceil(rect.width));
        var height = Math.max(1, Math.ceil(rect.height));
        if (width <= 1 || height <= 1) return { reason: "element_too_small" };
        var scale = Math.min(2, 1200 / Math.max(width, height, 1));
        var clone = element.cloneNode(true);
        inlineComputedStyles(element, clone);
        clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
        clone.style.margin = "0";
        clone.style.transform = "none";
        clone.style.width = width + "px";
        clone.style.minWidth = width + "px";
        clone.style.height = height + "px";
        clone.style.minHeight = height + "px";
        var serialized = new XMLSerializer().serializeToString(clone);
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '"><foreignObject width="100%" height="100%">' + serialized + '</foreignObject></svg>';
        var blobUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
        var blobResult = await drawSvgScreenshot(svg, width, height, scale, blobUrl, function () {
          URL.revokeObjectURL(blobUrl);
        });
        if (blobResult.dataUrl) return blobResult;

        var svgDataUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        var dataResult = await drawSvgScreenshot(svg, width, height, scale, svgDataUrl);
        return dataResult.dataUrl ? dataResult : { reason: dataResult.reason || blobResult.reason || "unknown_error" };
      } catch (error) {
        return { reason: error && error.message ? String(error.message) : "unknown_error" };
      }
  }

  function collect(element) {
    var rect = element.getBoundingClientRect();
    var attrs = attrMap(element);
    var visibleText = textOf(element);
    var accessibleName = accessibleNameOf(element);
    var computed = window.getComputedStyle(element);
    return {
      tag: element.tagName.toLowerCase(),
      role: roleOf(element),
      visibleText: visibleText,
      accessibleName: accessibleName,
      attributes: attrs,
      selectors: selectorsOf(element, attrs, visibleText, accessibleName),
      domPath: cssPath(element),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      style: {
        display: computed.display,
        position: computed.position,
        color: computed.color,
        backgroundColor: computed.backgroundColor,
        fontSize: computed.fontSize,
        fontWeight: computed.fontWeight,
        margin: computed.margin,
        padding: computed.padding
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1
      },
      surroundings: {
        parentSummary: summary(element.parentElement),
        childrenSummary: Array.prototype.slice.call(element.children || [], 0, 5).map(summary).filter(Boolean),
        previousSiblings: [summary(element.previousElementSibling)].filter(Boolean),
        nextSiblings: [summary(element.nextElementSibling)].filter(Boolean)
      }
    };
  }

  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.setAttribute("data-blade-html-select-overlay", "true");
      overlay.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,.14);border-radius:6px;box-shadow:0 0 0 9999px rgba(15,23,42,.08);display:none;";
      document.documentElement.appendChild(overlay);
    }
    if (!tip) {
      tip = document.createElement("div");
      tip.textContent = "点击要调整的内容，按 Esc 取消";
      tip.style.cssText = "position:fixed;z-index:2147483647;left:12px;top:12px;padding:6px 10px;border-radius:999px;background:#0f172a;color:#fff;font:12px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;pointer-events:none;";
      document.documentElement.appendChild(tip);
    }
  }

  function hideOverlay() {
    if (overlay) overlay.style.display = "none";
    if (tip) tip.remove();
    tip = null;
  }

  function updateOverlay(element) {
    ensureOverlay();
    var rect = element.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = rect.left + "px";
    overlay.style.top = rect.top + "px";
    overlay.style.width = rect.width + "px";
    overlay.style.height = rect.height + "px";
  }

  function targetElement(event) {
    var target = event.target;
    if (!target || target.nodeType !== 1) return null;
    if (target.getAttribute && target.getAttribute("data-blade-html-select-overlay")) return null;
    return target;
  }

  function onPointerMove(event) {
    if (!active) return;
    var element = targetElement(event);
    if (element) updateOverlay(element);
  }

  async function onClick(event) {
    if (!active) return;
    var element = targetElement(event);
    if (!element) return;
    event.preventDefault();
    event.stopPropagation();
    var payload = collect(element);
    var screenshot = await elementScreenshot(element);
    if (screenshot.dataUrl) {
      payload.screenshotDataUrl = screenshot.dataUrl;
      payload.screenshotStatus = "included";
    } else {
      payload.screenshotStatus = "failed";
      payload.screenshotError = screenshot.reason || "unknown_error";
    }
    send("html-element-selected", { payload: payload });
    stop();
  }

  function onKeyDown(event) {
    if (event.key === "Escape") {
      send("html-select-cancelled", {});
      stop();
    }
  }

  function start(nextRequestId) {
    requestId = String(nextRequestId || "");
    active = true;
    ensureOverlay();
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    send("html-select-ready", {});
  }

  function stop() {
    active = false;
    hideOverlay();
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
  }

  window.addEventListener("message", function (event) {
    var data = event.data || {};
    if (!data.__bladeHtmlPreview) return;
    if (data.fileKey !== String(meta.fileKey || "")) return;
    if (data.type === "html-select-start") start(data.requestId);
    if (data.type === "html-select-cancel") stop();
  });

  send("html-select-ready", {});
})();
`

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, "<\\/")
}

export function injectHtmlSelectionBridge(html: string, meta: HtmlSelectionBridgeMeta): string {
  const script = `<script>window.__bladeHtmlSelectionMeta=${escapeScriptJson(meta)};${BRIDGE_SCRIPT_BODY}<\/script>`
  const bodyClose = /<\/body\s*>/i
  if (bodyClose.test(html)) {
    return html.replace(bodyClose, `${script}</body>`)
  }
  return `${html}${script}`
}
