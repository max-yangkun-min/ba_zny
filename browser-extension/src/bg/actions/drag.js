// 动作：拖拽（仅坐标模式，CDP 鼠标拖拽为主、DOM pointer/HTML5 拖拽为兜底，含排序命中校验）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
import { sleep, parseFrameRef } from "../util.js";
import { cdp } from "../cdp.js";
import { hideForToolUse, showAfterToolUse, updateCursor, setCursorDragging } from "../indicators.js";
import { getElementCoords } from "./cursor.js";
import { getViewportMetrics, hitTestPoint, normalizeViewportPoint } from "../geometry.js";

export async function executeDrag(tabId, args) {
  const steps = Math.max(4, Math.min(60, Number(args.steps) || 18));
  const durationMs = Math.max(120, Math.min(3000, Number(args.duration_ms || args.durationMs) || 700));
  const refArgs = ["from_ref", "handle_ref", "item_ref", "to_ref", "before_ref", "after_ref"]
    .filter((key) => args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== "");
  if (refArgs.length > 0) {
    return {
      error: "drag only supports coordinates; use --from-x --from-y --to-x --to-y. Use read rect/drop points to choose coordinates.",
      code: "drag_requires_coordinates",
      unsupported_args: refArgs,
    };
  }

  let fromSpec;
  if (args.from_x !== undefined && args.from_y !== undefined) {
    fromSpec = { x: Number(args.from_x), y: Number(args.from_y), mode: "coordinate" };
  } else {
    return { error: "drag requires --from-x and --from-y", code: "invalid_args" };
  }

  let toSpec;
  if (args.to_x !== undefined && args.to_y !== undefined) {
    toSpec = { x: Number(args.to_x), y: Number(args.to_y), mode: "coordinate" };
  } else {
    return { error: "drag requires --to-x and --to-y", code: "invalid_args" };
  }

  const attempts = [];

  await hideForToolUse(tabId);
  try {
    await sleep(50);
    const fromResolved = await resolveViewportPoint(tabId, fromSpec);
    if (fromResolved.error) return fromResolved;
    const toResolved = await resolveViewportPoint(tabId, toSpec);
    if (toResolved.error) return toResolved;
    const from = fromResolved.point;
    const to = toResolved.point;
    if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
      return { error: "drag coordinates must be finite numbers", code: "invalid_args" };
    }
    if (fromResolved.hit?.code === "blade_control_overlay" || toResolved.hit?.code === "blade_control_overlay") {
      return {
        error: "drag coordinate hits Blade control overlay",
        code: "blade_control_overlay",
        from_hit: fromResolved.hit,
        to_hit: toResolved.hit,
        viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
      };
    }

    const beforeOrder = await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    attempts.push(await performCdpDrag(tabId, fromResolved, toResolved, toSpec, steps, durationMs));
    let afterOrder = await getDragOrderSignatureFromPoint(tabId, to.x, to.y) || await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    if (!orderChanged(beforeOrder, afterOrder)) {
      attempts.push(await performDomPointerDrag(tabId, "", "", from, to, steps));
      afterOrder = await getDragOrderSignatureFromPoint(tabId, to.x, to.y) || await getDragOrderSignatureFromPoint(tabId, from.x, from.y);
    }
    const dispatched = attempts.some((attempt) => attempt && attempt.ok !== false);
    if (!dispatched) {
      return {
        error: "drag dispatch failed",
        code: "drag_dispatch_failed",
        from,
        to,
        from_resolved: fromResolved,
        to_resolved: toResolved,
        from_hit: fromResolved.hit,
        to_hit: toResolved.hit,
        viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
        steps,
        target_mode: "coordinate",
        attempts,
      };
    }
    const changed = orderChanged(beforeOrder, afterOrder);
    return {
      success: true,
      verified: changed,
      code: changed ? "drag_order_changed" : "drag_dispatched_but_order_unchanged",
      from,
      to,
      from_resolved: fromResolved,
      to_resolved: toResolved,
      from_hit: fromResolved.hit,
      to_hit: toResolved.hit,
      viewport_metrics: toResolved.viewport_metrics || fromResolved.viewport_metrics,
      steps,
      actual_path: attempts[0]?.path || null,
      target_mode: "coordinate",
      before_order: beforeOrder?.items || null,
      after_order: afterOrder?.items || null,
      attempts,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}

async function resolveViewportPoint(tabId, spec) {
  if (spec.mode === "coordinate") {
    const x = Number(spec.x);
    const y = Number(spec.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { error: "drag coordinates must be finite numbers", code: "invalid_args" };
    }
    const metrics = await getViewportMetrics(tabId);
    const point = normalizeViewportPoint(x, y, metrics);
    const hit = await hitTestPoint(tabId, point.x, point.y);
    return {
      point,
      hit,
      viewport_metrics: metrics,
      coordinate_epoch: await getCoordinateEpoch(tabId),
      coordinate_space: "viewport_css_pixel",
      input_coordinate_space: "viewport_css_pixel",
      source: "coordinate",
    };
  }

  const parsed = parseFrameRef(spec.refId || "");
  if (parsed.target.frameIds) {
    const coords = await getElementCoords(tabId, spec.refId);
    if (coords.error) return coords;
    const metrics = await getViewportMetrics(tabId);
    const point = normalizeViewportPoint(coords.x, coords.y, metrics);
    const hit = await hitTestPoint(tabId, point.x, point.y);
    return { point, hit, viewport_metrics: metrics, coordinate_epoch: await getCoordinateEpoch(tabId), coordinate_space: "viewport_css_pixel", source: "frame_ref", refId: spec.refId };
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (spec) => {
      const controlSelector = "#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble";
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const ensureLayoutTracker = () => {
        if (window.__bladeCoordinateTrackerInstalled) return;
        window.__bladeCoordinateTrackerInstalled = true;
        window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1;
        const bump = () => { window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1; };
        const bumpForMutations = (mutations) => {
          if (mutations?.every?.((mutation) => mutation.target?.closest?.(controlSelector))) return;
          bump();
        };
        window.addEventListener("scroll", bump, true);
        window.addEventListener("resize", bump, true);
        window.visualViewport?.addEventListener?.("scroll", bump, true);
        window.visualViewport?.addEventListener?.("resize", bump, true);
        try {
          new MutationObserver(bumpForMutations).observe(document.documentElement, {
            attributes: true,
            childList: true,
            subtree: true,
          });
        } catch {}
      };
      ensureLayoutTracker();
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const layoutSeq = () => Number(window.__bladeCoordinateLayoutSeq || 0);
      const metrics = () => ({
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
        layout_seq: layoutSeq(),
        control_layer_hidden: true,
        url: location.href,
      });
      const epoch = () => ({
        url: location.href,
        scroll_x: window.scrollX,
        scroll_y: window.scrollY,
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight,
        visual_viewport_width: window.visualViewport?.width || window.innerWidth,
        visual_viewport_height: window.visualViewport?.height || window.innerHeight,
        visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
        visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
        visual_viewport_scale: window.visualViewport?.scale || 1,
        device_pixel_ratio: window.devicePixelRatio || 1,
        layout_seq: layoutSeq(),
        control_layer_hidden: true,
      });
      const visible = (node) => {
        if (!node?.getBoundingClientRect) return false;
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
          rect.right > 0 && rect.left < window.innerWidth && style.display !== "none" &&
          style.visibility !== "hidden" && style.opacity !== "0";
      };
      const describe = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName?.toLowerCase() || "",
          role: el.getAttribute?.("role") || "",
          text: ((el.innerText || el.textContent || el.getAttribute?.("aria-label") || "") + "").replace(/\s+/g, " ").trim().slice(0, 120),
          ref: window.__assignPiRef ? window.__assignPiRef(el) : "",
          rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
        };
      };
      const hitAt = (point, owner) => {
        const node = document.elementFromPoint(point.x, point.y);
        const control = node?.closest?.(controlSelector);
        const clickable = node?.closest?.("button,a,input,textarea,select,[role='button'],[role='option'],[draggable='true'],[data-dnd-kit-draggable],[data-sortable-handle]");
        return {
          x: point.x,
          y: point.y,
          code: control ? "blade_control_overlay" : "ok",
          hit: describe(node),
          clickable: describe(clickable),
          matches_ref: Boolean(owner && node && (node === owner || owner.contains(node) || node.contains(owner))),
        };
      };
      const interactiveAt = (hitNode, owner) => {
        const interactive = hitNode?.closest?.("button,a,input,textarea,select,[role='button'],[role='checkbox'],[role='radio']");
        if (!interactive) return null;
        if (interactive === owner) return null;
        if (owner?.matches?.("button,a,input,textarea,select,[role='button'],[role='checkbox'],[role='radio']")) return null;
        return interactive;
      };
      const bestPointIn = (node, owner = node, preferred = [], options = {}) => {
        const rect = node.getBoundingClientRect();
        const left = clamp(rect.left, 1, window.innerWidth - 1);
        const right = clamp(rect.right, 1, window.innerWidth - 1);
        const top = clamp(rect.top, 1, window.innerHeight - 1);
        const bottom = clamp(rect.bottom, 1, window.innerHeight - 1);
        const candidateInputs = [
          ...preferred,
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.2, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.8, y: top + (bottom - top) * 0.5 },
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.25 },
          { x: left + (right - left) * 0.5, y: top + (bottom - top) * 0.75 },
        ];
        const candidates = candidateInputs.map((point, index) => ({
          x: Math.round(clamp(point.x, 1, window.innerWidth - 1)),
          y: Math.round(clamp(point.y, 1, window.innerHeight - 1)),
          kind: point.kind || (index < preferred.length ? "preferred" : "fallback"),
        }));
        const rejected_points = [];
        for (const point of candidates) {
          const hit = hitAt(point, owner);
          const badInteractive = options.avoidInteractive ? interactiveAt(document.elementFromPoint(point.x, point.y), owner) : null;
          if (hit.code === "blade_control_overlay") {
            rejected_points.push({ point, hit, reason: "blade_control_overlay" });
            continue;
          }
          if (!hit.matches_ref) {
            rejected_points.push({ point, hit, reason: "does_not_match_ref" });
            continue;
          }
          if (badInteractive) {
            rejected_points.push({ point, hit, reason: "interactive_child", interactive: describe(badInteractive) });
            continue;
          }
          return { point: { x: point.x, y: point.y }, hit, candidate_points: candidates, rejected_points };
        }
        const point = candidates[0];
        return { point: { x: point.x, y: point.y }, hit: hitAt(point, owner), candidate_points: candidates, rejected_points };
      };
      const findDragHandle = (root) => {
        const selectors = [
          "[data-sortable-handle]",
          "[data-dnd-kit-draggable]",
          "[data-rbd-drag-handle-draggable-id]",
          "[aria-label*='拖']",
          "[aria-label*='drag' i]",
          "[class*='drag' i]",
          "[class*='handle' i]",
          "[draggable='true']",
        ];
        for (const selector of selectors) {
          if (root.matches?.(selector)) return { node: root, kind: "item" };
          const found = root.querySelector?.(selector);
          if (found && visible(found)) return { node: found, kind: "explicit" };
        }
        const cursorHandle = Array.from(root.querySelectorAll?.("*") || []).find((node) => {
          if (!visible(node)) return false;
          const cursor = getComputedStyle(node).cursor;
          return cursor === "grab" || cursor === "grabbing" || cursor === "move";
        });
        if (cursorHandle) return { node: cursorHandle, kind: "explicit" };
        return { node: root, kind: "item" };
      };

      const root = window.__piElementMap[spec.refId]?.deref();
      if (!root) return { error: "Element " + spec.refId + " not found", code: "element_not_found" };
      if (!root.isConnected) return { error: "Element " + spec.refId + " is stale or detached; run read again.", code: "stale_ref_or_not_visible" };
      if (root.closest?.(controlSelector)) return { error: "目标属于 Blade 浏览器控制层，不是网页业务内容", code: "blade_control_overlay" };
      const scroll_before = metrics();
      root.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      await nextFrame();
      await nextFrame();
      const scroll_after = metrics();
      if (!visible(root)) return { error: "Element " + spec.refId + " is stale or not visible", code: "stale_ref_or_not_visible" };

      let target = root;
      let handle_kind = "";
      let preferred = [];
      let avoidInteractive = false;
      if (spec.mode === "drag_start") {
        const handle = findDragHandle(root);
        target = handle.node;
        handle_kind = handle.kind;
        const rect = target.getBoundingClientRect();
        const leftInset = Math.max(12, Math.min(42, rect.width * 0.18));
        preferred = handle.kind === "explicit"
          ? [{ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, kind: "explicit_handle_center" }]
          : [
              { x: rect.left + leftInset, y: rect.top + rect.height / 2, kind: "item_left_drag_zone" },
              { x: rect.left + Math.max(18, rect.width * 0.28), y: rect.top + rect.height / 2, kind: "item_content_drag_zone" },
            ];
        avoidInteractive = true;
      }
      const rect = target.getBoundingClientRect();
      if (spec.mode === "insert") {
        const inset = Math.max(4, Math.min(12, rect.height * 0.16));
        const leftInset = Math.max(18, Math.min(64, rect.width * 0.22));
        const y = spec.position === "before" ? rect.top + inset : rect.bottom - inset;
        preferred = [
          { x: rect.left + leftInset, y, kind: spec.position === "before" ? "before_left_insert_zone" : "after_left_insert_zone" },
          { x: rect.left + Math.max(24, rect.width * 0.32), y, kind: spec.position === "before" ? "before_content_insert_zone" : "after_content_insert_zone" },
        ];
        avoidInteractive = true;
      }
      const resolved = bestPointIn(target, target, preferred, { avoidInteractive });
      const targetRect = target.getBoundingClientRect();
      if (!resolved.hit?.matches_ref || resolved.hit?.code === "blade_control_overlay") {
        return {
          error: "Resolved coordinate does not hit the requested element",
          code: resolved.hit?.code === "blade_control_overlay" ? "blade_control_overlay" : "coordinate_mismatch",
          refId: spec.refId,
          mode: spec.mode,
          candidate_points: resolved.candidate_points,
          rejected_points: resolved.rejected_points,
          hit: resolved.hit,
          coordinate_epoch: epoch(),
        };
      }
      return {
        point: resolved.point,
        hit: resolved.hit,
        candidate_points: resolved.candidate_points,
        rejected_points: resolved.rejected_points,
        refId: spec.refId,
        mode: spec.mode,
        position: spec.position || "",
        handle_ref: window.__assignPiRef ? window.__assignPiRef(target) : spec.refId,
        handle_kind,
        rect: {
          left: Math.round(targetRect.left),
          top: Math.round(targetRect.top),
          width: Math.round(targetRect.width),
          height: Math.round(targetRect.height),
        },
        coordinate_space: "viewport_css_pixel",
        coordinate_epoch: epoch(),
        scroll_before,
        scroll_after,
        viewport_metrics: metrics(),
      };
    },
    args: [spec],
  });
  return results[0]?.result || { error: "Script failed" };
}

async function getCoordinateEpoch(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (!window.__bladeCoordinateTrackerInstalled) {
          window.__bladeCoordinateTrackerInstalled = true;
          window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1;
          const controlSelector = "#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble";
          const bump = () => { window.__bladeCoordinateLayoutSeq = Number(window.__bladeCoordinateLayoutSeq || 0) + 1; };
          const bumpForMutations = (mutations) => {
            if (mutations?.every?.((mutation) => mutation.target?.closest?.(controlSelector))) return;
            bump();
          };
          window.addEventListener("scroll", bump, true);
          window.addEventListener("resize", bump, true);
          window.visualViewport?.addEventListener?.("scroll", bump, true);
          window.visualViewport?.addEventListener?.("resize", bump, true);
          try {
            new MutationObserver(bumpForMutations).observe(document.documentElement, {
              attributes: true,
              childList: true,
              subtree: true,
            });
          } catch {}
        }
        return {
          url: location.href,
          scroll_x: window.scrollX,
          scroll_y: window.scrollY,
          viewport_width: window.innerWidth,
          viewport_height: window.innerHeight,
          visual_viewport_width: window.visualViewport?.width || window.innerWidth,
          visual_viewport_height: window.visualViewport?.height || window.innerHeight,
          visual_viewport_offset_left: window.visualViewport?.offsetLeft || 0,
          visual_viewport_offset_top: window.visualViewport?.offsetTop || 0,
          visual_viewport_scale: window.visualViewport?.scale || 1,
          device_pixel_ratio: window.devicePixelRatio || 1,
          layout_seq: Number(window.__bladeCoordinateLayoutSeq || 0),
          control_layer_hidden: true,
        };
      },
    });
    return results[0]?.result || {};
  } catch {
    return {};
  }
}

async function performCdpDrag(tabId, fromResolved, toResolved, toSpec, steps, durationMs) {
  const from = fromResolved.point;
  let to = toResolved.point;
  const attempt = {
    strategy: "cdp_coordinate_mouse_only",
    from,
    to,
    coordinate_only: true,
    from_epoch: fromResolved.coordinate_epoch || null,
    to_epoch: toResolved.coordinate_epoch || null,
    scroll_retargets: [],
  };
  try {
    let currentEpoch = toResolved.coordinate_epoch || await getCoordinateEpoch(tabId);
    let activation = activationPoint(from, to);
    let path = buildRealDragPath(from, activation, to, steps);
    attempt.path = path.map(formatPathPoint);
    await updateCursor(tabId, from.x, from.y);
    await sleep(120);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: from.x, y: from.y, button: "none", pointerType: "mouse",
    });
    await sleep(80);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse",
    });
    await setCursorDragging(tabId, true);
    await sleep(160);
    const activationPointInPath = path[1];
    await updateCursor(tabId, activationPointInPath.x, activationPointInPath.y);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: activationPointInPath.x, y: activationPointInPath.y, button: "left", buttons: 1, pointerType: "mouse",
    });
    await sleep(120);
    let remaining = path.slice(2);
    let cursorPoint = activationPointInPath;
    for (let i = 0; i < remaining.length; i++) {
      const point = remaining[i];
      await updateCursor(tabId, point.x, point.y);
      await cdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x: point.x, y: point.y, button: "left", buttons: 1, pointerType: "mouse",
      });
      cursorPoint = point;
      await sleep(durationMs / steps);
      const nextEpoch = await getCoordinateEpoch(tabId);
      if (toSpec?.refId && coordinateEpochChanged(currentEpoch, nextEpoch)) {
        const retarget = await resolveViewportPoint(tabId, toSpec);
        if (!retarget.error) {
          to = retarget.point;
          attempt.to = to;
          attempt.scroll_retargets.push({
            at_path_index: point.index,
            from_epoch: currentEpoch,
            to_epoch: retarget.coordinate_epoch || nextEpoch,
            to,
            resolved: retarget,
          });
          currentEpoch = retarget.coordinate_epoch || nextEpoch;
          const remainingSteps = Math.max(2, remaining.length - i - 1);
          remaining = buildRetargetPath(cursorPoint, to, remainingSteps);
          attempt.path.push(...remaining.map(formatPathPoint));
          i = -1;
        } else {
          attempt.scroll_retarget_error = retarget;
          currentEpoch = nextEpoch;
        }
      }
    }
    await sleep(160);
    const releaseEpoch = await getCoordinateEpoch(tabId);
    if (toSpec?.refId && coordinateEpochChanged(currentEpoch, releaseEpoch)) {
      const releaseResolved = await resolveViewportPoint(tabId, toSpec);
      if (!releaseResolved.error) {
        to = releaseResolved.point;
        attempt.release_resolved = releaseResolved;
        attempt.to = to;
        const hover = { x: to.x, y: to.y, kind: "release_retarget" };
        attempt.path.push(hover);
        await updateCursor(tabId, to.x, to.y);
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: to.x, y: to.y, button: "left", buttons: 1, pointerType: "mouse",
        });
        await sleep(120);
      } else {
        attempt.release_resolve_error = releaseResolved;
      }
    }
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse",
    });
    await setCursorDragging(tabId, false);
    await updateCursor(tabId, to.x, to.y);
    await sleep(300);
    attempt.ok = true;
  } catch (e) {
    await setCursorDragging(tabId, false);
    attempt.ok = false;
    attempt.error = e?.message || String(e);
  }
  return attempt;
}

export function coordinateEpochChanged(left = {}, right = {}) {
  return Boolean(
    left.url !== right.url ||
    Number(left.scroll_x) !== Number(right.scroll_x) ||
    Number(left.scroll_y) !== Number(right.scroll_y) ||
    Number(left.viewport_width) !== Number(right.viewport_width) ||
    Number(left.viewport_height) !== Number(right.viewport_height) ||
    Number(left.visual_viewport_width) !== Number(right.visual_viewport_width) ||
    Number(left.visual_viewport_height) !== Number(right.visual_viewport_height) ||
    Number(left.visual_viewport_offset_left) !== Number(right.visual_viewport_offset_left) ||
    Number(left.visual_viewport_offset_top) !== Number(right.visual_viewport_offset_top) ||
    Number(left.visual_viewport_scale) !== Number(right.visual_viewport_scale) ||
    Number(left.layout_seq) !== Number(right.layout_seq)
  );
}

export function formatPathPoint(point) {
  return { x: Math.round(point.x), y: Math.round(point.y), kind: point.kind || "" };
}

export function buildRetargetPath(from, to, steps) {
  return linearDragPath(from, to, Math.max(2, steps)).map((point, index) => ({
    ...point,
    index,
    kind: index === steps - 1 ? "retarget_hover" : "retarget",
  }));
}

export function buildRealDragPath(from, activation, to, steps) {
  const travelSteps = Math.max(2, steps);
  const raw = [
    { ...from, kind: "start" },
    { ...activation, kind: "activate" },
    ...linearDragPath(activation, to, travelSteps).map((point, index) => ({
      ...point,
      kind: index === travelSteps - 1 ? "hover" : "travel",
    })),
  ];
  return raw.map((point, index) => ({ ...point, index }));
}

export function linearDragPath(from, to, steps) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    points.push({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      index: i,
    });
  }
  return points;
}

async function performDomPointerDrag(tabId, sourceRef, targetRef, from, to, steps) {
  const attempt = { strategy: "dom_pointer_html5", from, to };
  try {
    const parsedSource = parseFrameRef(sourceRef || "");
    const parsedTarget = parseFrameRef(targetRef || "");
    if (parsedSource.target.frameIds || parsedTarget.target.frameIds) {
      return { ...attempt, ok: false, error: "frame refs not supported by dom pointer strategy" };
    }
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sourceRef, targetRef, from, to, steps) => {
        const source = sourceRef ? window.__piElementMap[sourceRef]?.deref() : document.elementFromPoint(from.x, from.y);
        const target = targetRef ? window.__piElementMap[targetRef]?.deref() : document.elementFromPoint(to.x, to.y);
        if (!source) return { ok: false, error: "source not found" };
        const dataTransfer = new DataTransfer();
        const dispatch = (node, event) => node?.dispatchEvent(event);
        const pointer = (type, point, buttons = 1) => new PointerEvent(type, {
          bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: "mouse",
          isPrimary: true, button: 0, buttons, clientX: point.x, clientY: point.y,
          screenX: window.screenX + point.x, screenY: window.screenY + point.y,
          pageX: point.x + window.scrollX, pageY: point.y + window.scrollY,
        });
        const mouse = (type, point, buttons = 1) => new MouseEvent(type, {
          bubbles: true, cancelable: true, composed: true, button: 0, buttons,
          clientX: point.x, clientY: point.y, screenX: window.screenX + point.x, screenY: window.screenY + point.y,
        });
        const drag = (type, point) => new DragEvent(type, {
          bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y, dataTransfer,
        });
        dispatch(source, pointer("pointerover", from, 0));
        dispatch(source, mouse("mouseover", from, 0));
        dispatch(source, pointer("pointerdown", from, 1));
        dispatch(source, mouse("mousedown", from, 1));
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const distance = Math.hypot(dx, dy) || 1;
        const activation = { x: from.x + (dx / distance) * 12, y: from.y + (dy / distance) * 12 };
        dispatch(source, pointer("pointermove", activation, 1));
        dispatch(source, mouse("mousemove", activation, 1));
        dispatch(source, drag("dragstart", activation));
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const point = { x: activation.x + (to.x - activation.x) * t, y: activation.y + (to.y - activation.y) * t };
          const over = document.elementFromPoint(point.x, point.y) || target || source;
          dispatch(over, pointer("pointermove", point, 1));
          dispatch(over, mouse("mousemove", point, 1));
          const dragOver = drag("dragover", point);
          dragOver.preventDefault();
          dispatch(over, dragOver);
          if (i === steps) {
            const drop = drag("drop", to);
            drop.preventDefault();
            dispatch(over, drop);
          }
        }
        const release = document.elementFromPoint(to.x, to.y) || target || source;
        dispatch(release, pointer("pointerup", to, 0));
        dispatch(release, mouse("mouseup", to, 0));
        dispatch(source, drag("dragend", to));
        return { ok: true };
      },
      args: [parsedSource.refId, parsedTarget.refId, from, to, steps],
    });
    Object.assign(attempt, result[0]?.result || { ok: false, error: "script failed" });
  } catch (e) {
    attempt.ok = false;
    attempt.error = e?.message || String(e);
  }
  await sleep(250);
  return attempt;
}

export function activationPoint(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  const activationDistance = Math.min(18, Math.max(10, distance * 0.08));
  return {
    x: from.x + (dx / distance) * activationDistance,
    y: from.y + (dy / distance) * activationDistance,
  };
}

async function getDragOrderSignatureFromPoint(tabId, x, y) {
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return null;
        const container = el.closest?.("[data-sortable],.sortable-list,ol,ul,[aria-label*='排序']") || el.parentElement;
        if (!container) return null;
        const clean = (text) => (text || "").replace(/\s+/g, " ").trim();
        const items = Array.from(container.querySelectorAll(":scope > li,[draggable='true']"))
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
          })
          .map((node) => {
            const clone = node.cloneNode(true);
            clone.querySelectorAll("button").forEach((button) => button.remove());
            return clean(node.getAttribute("aria-label") || clone.textContent || node.textContent).slice(0, 120);
          })
          .filter(Boolean);
        const rect = container.getBoundingClientRect();
        return {
          container_ref: window.__assignPiRef ? window.__assignPiRef(container) : "",
          container_rect: `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
          items,
          source: "point",
        };
      },
      args: [Number(x), Number(y)],
    });
    return results[0]?.result || null;
  } catch {
    return null;
  }
}

export function orderChanged(beforeOrder, afterOrder) {
  if (!beforeOrder?.items?.length || !afterOrder?.items?.length) return false;
  return JSON.stringify(beforeOrder.items) !== JSON.stringify(afterOrder.items);
}
