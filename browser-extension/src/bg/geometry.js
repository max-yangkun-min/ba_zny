// 视口 / 坐标几何。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 本步先播种 getViewportMetrics（observe 与 actions 共用）；
// 更多几何/命中测试/坐标换算助手随 actions 抽离时归位。

/** 通过注入脚本读取当前视口尺寸、DPR、滚动位置等。失败返回空对象。 */
export async function getViewportMetrics(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight,
        scroll_x: window.scrollX,
        scroll_y: window.scrollY,
        device_pixel_ratio: window.devicePixelRatio || 1,
        page_scale_factor: window.visualViewport?.scale || 1,
        visual_viewport_width: window.visualViewport?.width || window.innerWidth,
        visual_viewport_height: window.visualViewport?.height || window.innerHeight,
        visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
        visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
        url: location.href,
      }),
    });
    return results[0]?.result || {};
  } catch {
    return {};
  }
}

/** 在 (x,y) 处做命中测试，返回命中元素与最近可点祖先的结构化描述（含大容器判定）。 */
export async function hitTestPoint(tabId, x, y) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y) => {
        const node = document.elementFromPoint(x, y);
        const control = node?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble");
        const actionableSelector = [
          "button",
          "a",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='menuitem']",
          "[role='menuitemcheckbox']",
          "[role='menuitemradio']",
          "[role='option']",
          "[onclick]",
          "[tabindex]",
          "[draggable='true']",
          "[data-dnd-kit-draggable]",
          "[data-sortable-handle]",
        ].join(",");
        const clickable = node?.closest?.(actionableSelector);
        const clean = (value, limit = 120) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
        const directText = (el) => {
          if (!el) return "";
          const childText = Array.from(el.children || [])
            .map((child) => child.innerText || child.textContent || "")
            .join(" ");
          return clean((el.innerText || el.textContent || "").replace(childText, " "));
        };
        const isActionable = (el) => Boolean(el?.matches?.(actionableSelector));
        const isLargeContainer = (rect) => {
          const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
          const area = rect.width * rect.height;
          return area > viewportArea * 0.18 || rect.width > window.innerWidth * 0.55 || rect.height > window.innerHeight * 0.45;
        };
        const describe = (el) => {
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          const ariaLabel = el.getAttribute?.("aria-label") || "";
          const title = el.getAttribute?.("title") || "";
          return {
            tag: el.tagName?.toLowerCase() || "",
            role: el.getAttribute?.("role") || "",
            text: clean(el.innerText || el.textContent || ariaLabel || title),
            direct_text: directText(el),
            aria_label: clean(ariaLabel),
            title: clean(title),
            ref: window.__assignPiRef ? window.__assignPiRef(el) : "",
            rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
            rect_area: Math.round(rect.width * rect.height),
            is_actionable: isActionable(el),
            is_large_container: isLargeContainer(rect),
          };
        };
        return {
          x,
          y,
          code: control ? "blade_control_overlay" : "ok",
          hit: describe(node),
          clickable: describe(clickable),
        };
      },
      args: [x, y],
    });
    return results[0]?.result || { code: "no_result" };
  } catch (e) {
    return { code: "hit_test_failed", error: e?.message || String(e) };
  }
}

/**
 * 计算截图的"显示尺寸"：把 viewport CSS 尺寸按最长边 ≤ maxEdge 等比缩放。
 * 这一步在扩展侧完成，使模型看到的图 = displayed 尺寸，host 不再二次缩放，
 * CLI 得以用 displayed 尺寸确定性换算截图坐标。纯函数。
 */
export function computeDisplayedSize(viewportWidth, viewportHeight, maxEdge = 1280) {
  const w = Math.max(0, Math.round(Number(viewportWidth) || 0));
  const h = Math.max(0, Math.round(Number(viewportHeight) || 0));
  if (w <= 0 || h <= 0) return { width: w, height: h };
  const longest = Math.max(w, h);
  if (longest <= maxEdge) return { width: w, height: h };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/** 将坐标夹取到当前视口范围内并取整（视口尺寸未知时不设上界）。纯函数。 */
export function normalizeViewportPoint(x, y, metrics = {}) {
  const width = Number(metrics.visual_viewport_width || metrics.viewport_width || 0);
  const height = Number(metrics.visual_viewport_height || metrics.viewport_height || 0);
  const maxX = width > 2 ? width - 1 : Number.POSITIVE_INFINITY;
  const maxY = height > 2 ? height - 1 : Number.POSITIVE_INFINITY;
  return {
    x: Math.round(Math.min(maxX, Math.max(1, Number(x)))),
    y: Math.round(Math.min(maxY, Math.max(1, Number(y)))),
  };
}

/** 校验坐标点击命中的元素是否与 expected_text 一致；不符/歧义/大容器时返回错误对象，符合返回 null。纯函数。 */
export function validateCoordinateClickTarget(hitTest, expected_text) {
  const expectedText = String(expected_text || "").replace(/\s+/g, " ").trim();
  if (!expectedText) return null;
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const matches = (value) => {
    const text = normalize(value);
    return text && (text.includes(expectedText) || expectedText.includes(text));
  };
  const clickableCandidates = [
    hitTest?.clickable?.aria_label,
    hitTest?.clickable?.title,
    hitTest?.clickable?.direct_text,
    hitTest?.clickable?.text,
    hitTest?.clickable?.role,
  ];
  if (hitTest?.clickable?.is_actionable && clickableCandidates.some(matches)) {
    return null;
  }
  const hitCandidates = [
    hitTest?.hit?.aria_label,
    hitTest?.hit?.title,
    hitTest?.hit?.direct_text,
    hitTest?.hit?.text,
    hitTest?.hit?.role,
  ];
  if (!hitTest?.clickable && hitTest?.hit && !hitTest.hit.is_large_container && hitCandidates.some(matches)) {
    return null;
  }
  if ((hitTest?.clickable?.is_large_container || hitTest?.hit?.is_large_container) && [...clickableCandidates, ...hitCandidates].some(matches)) {
    return {
      error: `坐标点击命中了包含 "${expectedText}" 的大容器，无法确认具体目标，已取消点击。请重新 read、使用 ref，或重新换算截图坐标。`,
      code: "coordinate_target_ambiguous",
      expected_text: expectedText,
      hit: hitTest?.clickable || hitTest?.hit || null,
      hit_test: hitTest || null,
    };
  }
  const candidates = [...clickableCandidates, ...hitCandidates].map(normalize).filter(Boolean);
  const actual = candidates[0] || "";
  return {
    error: actual
      ? `坐标点击命中 "${actual}"，不符合期望目标 "${expectedText}"，已取消点击。请重新 read 或使用缩放图坐标换算。`
      : `坐标点击没有命中可确认元素，不符合期望目标 "${expectedText}"，已取消点击。请重新 read 或使用缩放图坐标换算。`,
    code: "coordinate_target_mismatch",
    expected_text: expectedText,
    hit: hitTest?.clickable || hitTest?.hit || null,
    hit_test: hitTest || null,
  };
}
