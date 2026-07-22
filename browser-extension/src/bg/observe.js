// 观察层：截图 / 操作意图 / 页面结构读取（accessibility tree 桥接）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
// 需求 6（语义引擎桥接）与需求 1（截图坐标元数据）的落点。
import { sleep } from "./util.js";
import { attachDebugger, cdp } from "./cdp.js";
import {
  hideForToolUse,
  hideControlLayer,
  showAfterToolUse,
  showControlLayer,
  setAgentIntent,
  clearAgentIntent,
} from "./indicators.js";
import { getViewportMetrics, computeDisplayedSize } from "./geometry.js";

/** base64 → Blob（不经过受 extension CSP 限制的 data: URL fetch）。 */
function base64ToBlob(data, mime) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/** Blob → base64（分块避免超长字符串栈溢出）。 */
async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 把 CDP 物理像素截图重采样到 displayed 尺寸（viewport CSS 空间、最长边 ≤ 1280）。
 * 消除"物理→viewport"与"host 1280 二次缩放"两段叠加，使坐标换算确定性。
 * 返回 { data, width, height }；无需缩放时（尺寸已一致）原样返回。
 */
async function resampleToDisplayed(data, format, displayed) {
  const mime = format === "jpeg" ? "image/jpeg" : "image/png";
  const bitmap = await createImageBitmap(await base64ToBlob(data, mime));
  try {
    // viewport 尺寸未知时无法算 displayed，退回物理尺寸（不缩放），保证返回图与上报尺寸一致。
    if (!(displayed.width > 0) || !(displayed.height > 0)) {
      return { data, width: bitmap.width, height: bitmap.height };
    }
    if (bitmap.width === displayed.width && bitmap.height === displayed.height) {
      return { data, width: displayed.width, height: displayed.height };
    }
    const canvas = new OffscreenCanvas(displayed.width, displayed.height);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, displayed.width, displayed.height);
    const blobOptions = mime === "image/jpeg" ? { type: mime, quality: 0.85 } : { type: mime };
    const blob = await canvas.convertToBlob(blobOptions);
    return { data: await blobToBase64(blob), width: displayed.width, height: displayed.height };
  } finally {
    bitmap.close?.();
  }
}

export async function executeScreenshot(tabId, args = {}) {
  const includeControlUi = Boolean(args.include_control_ui || args.includeControlUi);
  if (includeControlUi) await hideForToolUse(tabId);
  else await hideControlLayer(tabId);
  try {
    await sleep(100);
    const viewportMetrics = await getViewportMetrics(tabId);
    await attachDebugger(tabId);
    const result = await cdp(tabId, "Page.captureScreenshot", {
      format: args.format || "png",
      quality: args.quality || 80,
    });
    const format = args.format || "png";
    const dpr = Number(viewportMetrics.device_pixel_ratio || 1) || 1;
    const viewportWidth = Number(viewportMetrics.viewport_width || viewportMetrics.visual_viewport_width || 0) || 0;
    const viewportHeight = Number(viewportMetrics.viewport_height || viewportMetrics.visual_viewport_height || 0) || 0;
    // displayed = 模型将看到的图：viewport CSS 空间、最长边 ≤ 1280。
    // 扩展侧一次性重采样到此尺寸，host 不再二次缩放，CLI 用 displayed 尺寸确定性换算。
    const displayed = computeDisplayedSize(viewportWidth, viewportHeight, 1280);
    const resampled = await resampleToDisplayed(result.data, format, displayed);
    return {
      image: resampled.data,
      format,
      viewport_metrics: viewportMetrics,
      screenshot_width: Math.round(viewportWidth * dpr),
      screenshot_height: Math.round(viewportHeight * dpr),
      displayed_width: resampled.width,
      displayed_height: resampled.height,
      viewport_width: viewportWidth,
      viewport_height: viewportHeight,
      device_pixel_ratio: dpr,
      coordinate_space: "viewport_css_pixel",
    };
  } finally {
    // 截图失败也要恢复视觉指示和停止按钮
    if (includeControlUi) await showAfterToolUse(tabId);
    else await showControlLayer(tabId);
  }
}

export async function executeIntent(tabId, args = {}) {
  if (args.clear || args.text === "" || args.description === "") {
    await clearAgentIntent(tabId);
    return { success: true, cleared: true };
  }
  const text = args.text || args.description;
  if (!text) return { error: "intent requires text or --clear", code: "invalid_args" };
  await setAgentIntent(tabId, text, args.state || "normal");
  return { success: true };
}

export async function executeReadPage(tabId, args = {}) {
  await hideForToolUse(tabId);
  try {
    await sleep(50);
    const frameId = Number.isInteger(args.frameId) ? args.frameId : null;
    const readAllFrames = frameId === null && !args.refId;
    const target = frameId !== null
      ? { tabId, frameIds: [frameId] }
      : (readAllFrames ? { tabId, allFrames: true } : { tabId });
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target,
        func: (filter, depth, maxChars, refId) => {
          return window.__generateAccessibilityTree(filter, depth, maxChars, refId);
        },
        args: [args.filter || "all", args.depth || 15, args.maxChars || null, args.refId || null],
      });
    } catch (e) {
      if (frameId !== null) {
        return { error: "Frame frame_" + frameId + " not found", code: "frame_not_found" };
      }
      results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (filter, depth, maxChars, refId) => {
          return window.__generateAccessibilityTree(filter, depth, maxChars, refId);
        },
        args: [args.filter || "all", args.depth || 15, args.maxChars || null, args.refId || null],
      });
    }
    const readableResults = results
      .map((item) => ({ frameId: item.frameId ?? 0, result: item.result }))
      .filter((item) => item.result && !item.result.error);
    if (readableResults.length === 0) {
      const first = results[0]?.result;
      if (first?.error) return first;
      if (frameId !== null) return { error: "Frame frame_" + frameId + " not found", code: "frame_not_found" };
      return await fallbackReadPageSnapshot(tabId, args, results);
    }

    const main = readableResults.find((item) => item.frameId === 0) || readableResults[0];
    const mergedPageContent = readableResults
      .map((item) => {
        const content = item.result.pageContent || "";
        if (!content) return "";
        if (item.frameId === 0) return content;
        const rewritten = rewriteFrameRefsInContent(content, item.frameId);
        return `iframe frame_${item.frameId}\n${rewritten}`;
      })
      .filter(Boolean)
      .join("\n");
    const pageContent = limitMergedPageContent(mergedPageContent, args.maxChars);

    return {
      ...main.result,
      pageContent,
      viewport_metrics: await getViewportMetrics(tabId),
      summary: mergeReadSummaries(
        readableResults.map((item) => item.result.summary),
        main.result.summary,
      ),
      hint: frameId !== null
        ? [main.result.hint, "当前为 iframe frame_" + frameId + " 的局部读取。"]
          .filter(Boolean)
          .join(" ")
        : readableResults.length > 1
        ? [main.result.hint, "页面包含 iframe；iframe 内元素会显示为 frame_<id>:ref_<n>。"]
          .filter(Boolean)
          .join(" ")
        : main.result.hint,
    };
  } finally {
    await showAfterToolUse(tabId);
  }
}

async function fallbackReadPageSnapshot(tabId, args = {}, scriptResults = []) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (maxChars) => {
        const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
        const visible = (node) => {
          if (!node?.getBoundingClientRect) return false;
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 &&
            rect.bottom > 0 && rect.top < window.innerHeight &&
            rect.right > 0 && rect.left < window.innerWidth &&
            style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
        };
        const describe = (node) => {
          const rect = node.getBoundingClientRect();
          const tag = node.tagName?.toLowerCase() || "element";
          const role = node.getAttribute?.("role") || "";
          const label = clean(
            node.getAttribute?.("aria-label") ||
            node.getAttribute?.("placeholder") ||
            node.innerText ||
            node.textContent ||
            node.value
          ).slice(0, 100);
          const ref = window.__assignPiRef ? window.__assignPiRef(node) : "";
          const parts = [tag];
          if (role) parts.push(`role="${role}"`);
          if (label) parts.push(`"${label}"`);
          if (ref) parts.push(`[${ref}]`);
          parts.push(`rect="${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}"`);
          return parts.join(" ");
        };
        const nodes = Array.from(document.querySelectorAll([
          "button",
          "a[href]",
          "input",
          "textarea",
          "select",
          "[role='button']",
          "[role='link']",
          "[role='menuitem']",
          "[role='option']",
          "[contenteditable='true']",
          "h1",
          "h2",
          "h3",
        ].join(","))).filter(visible);
        let lines = nodes.map(describe).filter(Boolean).slice(0, 80);
        if (lines.length === 0) {
          const bodyText = clean(document.body?.innerText || document.body?.textContent || "").slice(0, 2000);
          if (bodyText) lines = [`visible_text "${bodyText}"`];
        }
        let pageContent = lines.join("\n");
        if (maxChars && pageContent.length > Number(maxChars)) {
          pageContent = pageContent.slice(0, Number(maxChars));
        }
        return {
          title: document.title || "",
          url: location.href,
          pageContent,
          summary: {
            read_fallback: true,
            code: "read_page_no_accessibility_result",
            interactive_count: lines.length,
          },
          hint: "页面结构读取失败，已返回可见内容兜底快照；能看到 ref 时优先使用 ref，无法确认目标时先截图或请用户确认。",
          fallback_reason: "read_page_no_accessibility_result",
        };
      },
      args: [args.maxChars || null],
    });
    return results[0]?.result || {
      error: "No result",
      code: "read_page_no_accessibility_result",
      script_result_count: scriptResults.length,
    };
  } catch (e) {
    return {
      error: "No result",
      code: "read_page_no_accessibility_result",
      detail: e?.message || String(e),
      script_result_count: scriptResults.length,
    };
  }
}

export function rewriteFrameRefsInContent(content, frameId) {
  return String(content || "")
    .replace(/\[(ref_\d+)\]/g, `[frame_${frameId}:$1]`)
    .replace(/(\b(?:[a-z_]*ref|ref)=")(ref_\d+)(")/g, `$1frame_${frameId}:$2$3`);
}

export function limitMergedPageContent(content, maxChars) {
  const limit = Number(maxChars);
  if (!limit || !Number.isFinite(limit) || content.length <= limit) return content;
  const truncated = content.slice(0, limit);
  const lastNewline = truncated.lastIndexOf("\n");
  const prefix = lastNewline > 0 ? truncated.slice(0, lastNewline) : truncated;
  return prefix + `\n[truncated: ${content.length} chars total, showing first ${limit}. Use filter="interactive" or refId to narrow scope]`;
}

export function mergeReadSummaries(summaries, primarySummary = null) {
  const merged = {};
  let interactiveCount = 0;
  let overlayCount = 0;
  let activeOverlayKind = "";
  const popupSummary = {
    blocking_dialogs: 0,
    control_popups: 0,
    hidden_residue_count: 0,
    active_popup_type: "",
    visible_dialog_title: "",
    visible_dialog_rect: "",
  };
  const options = [];
  let preferredConversation = null;
  for (const summary of summaries || []) {
    if (!summary) continue;
    interactiveCount += Number(summary.interactive_count || 0);
    overlayCount += Number(summary.overlay_count || 0);
    if (!activeOverlayKind && summary.active_overlay_kind) {
      activeOverlayKind = summary.active_overlay_kind;
    }
    merged.has_dialog = Boolean(merged.has_dialog || summary.has_dialog);
    merged.has_control_popup = Boolean(merged.has_control_popup || summary.has_control_popup);
    if (!merged.active_popup_type && summary.active_popup_type) {
      merged.active_popup_type = summary.active_popup_type;
    } else if (merged.active_popup_type !== "date_picker" && summary.active_popup_type === "date_picker") {
      merged.active_popup_type = summary.active_popup_type;
    }
    if (summary.popup_summary) {
      popupSummary.blocking_dialogs += Number(summary.popup_summary.blocking_dialogs || 0);
      popupSummary.control_popups += Number(summary.popup_summary.control_popups || 0);
      popupSummary.hidden_residue_count += Number(summary.popup_summary.hidden_residue_count || 0);
      if (!popupSummary.active_popup_type && summary.popup_summary.active_popup_type) {
        popupSummary.active_popup_type = summary.popup_summary.active_popup_type;
      } else if (popupSummary.active_popup_type !== "date_picker" && summary.popup_summary.active_popup_type === "date_picker") {
        popupSummary.active_popup_type = summary.popup_summary.active_popup_type;
      }
      if (!popupSummary.visible_dialog_title && summary.popup_summary.visible_dialog_title) {
        popupSummary.visible_dialog_title = summary.popup_summary.visible_dialog_title;
      }
      if (!popupSummary.visible_dialog_rect && summary.popup_summary.visible_dialog_rect) {
        popupSummary.visible_dialog_rect = summary.popup_summary.visible_dialog_rect;
      }
    }
    merged.has_iframe = Boolean(merged.has_iframe || summary.has_iframe);
    merged.has_tablist = Boolean(merged.has_tablist || summary.has_tablist);
    merged.page_busy = Boolean(merged.page_busy || summary.page_busy);
    merged.input_ready = Boolean(merged.input_ready || summary.input_ready);
    if (!merged.active_region && summary.active_region) merged.active_region = summary.active_region;
    if (Array.isArray(summary.visible_options)) options.push(...summary.visible_options);
    if (
      summary.input_ready &&
      !summary.page_busy &&
      (summary.latest_question || (Array.isArray(summary.visible_options) && summary.visible_options.length > 0))
    ) {
      preferredConversation = summary;
    } else if (!preferredConversation && (summary.latest_question || Array.isArray(summary.visible_options))) {
      preferredConversation = summary;
    }
  }
  merged.interactive_count = interactiveCount;
  if (overlayCount > 0) {
    merged.overlay_count = overlayCount;
    merged.active_overlay_kind = activeOverlayKind;
  }
  if (
    popupSummary.blocking_dialogs ||
    popupSummary.control_popups ||
    popupSummary.hidden_residue_count ||
    popupSummary.active_popup_type ||
    popupSummary.visible_dialog_title
  ) {
    merged.popup_summary = popupSummary;
  }
  if (preferredConversation?.latest_question) {
    merged.latest_question = preferredConversation.latest_question;
  }
  if (Array.isArray(preferredConversation?.visible_options) && preferredConversation.visible_options.length > 0) {
    merged.visible_options = preferredConversation.visible_options.slice(0, 12);
  } else if (options.length > 0) {
    merged.visible_options = [...new Set(options)].slice(0, 12);
  }
  const primary = primarySummary || (summaries || []).find(Boolean);
  for (const key of [
    "focused_editable",
    "scroll_top",
    "scroll_height",
    "has_content_above",
    "has_content_below",
  ]) {
    if (primary && Object.prototype.hasOwnProperty.call(primary, key)) {
      merged[key] = primary[key];
    }
  }
  return merged;
}
