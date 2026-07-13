// 动作：文件上传（经 CDP DOM.setFileInputFiles 写入 input[type=file]，含路径安全校验与回读验证）。
// 拆分自 background.js（见 docs/specs/260710-browser-control-optimization/background-refactor-plan.md）。
import { parseFrameRef } from "../util.js";
import { cdp } from "../cdp.js";
import { moveCursorToUploadTarget } from "./cursor.js";

/** 校验上传路径：拒绝空值、通配符、目录。纯函数。 */
export function isSafeUploadPath(path) {
  const value = String(path || "").trim();
  if (!value) return { ok: false, error: "upload requires --path", code: "file_not_found" };
  if (/[\*\?]/.test(value)) return { ok: false, error: "upload path must be a single explicit file, not a glob", code: "permission_denied" };
  if (/[\\/]$/.test(value)) return { ok: false, error: "upload path points to a directory, not a file", code: "permission_denied" };
  return { ok: true, path: value };
}

export async function executeUpload(tabId, args) {
  const refId = args.ref_id || args.refId || args.ref;
  if (!refId) return { error: "upload requires ref_id", code: "element_not_found" };
  const pathCheck = isSafeUploadPath(args.path);
  if (!pathCheck.ok) return pathCheck;
  const visualTarget = await moveCursorToUploadTarget(tabId, refId);

  const parsed = parseFrameRef(refId);
  const targetResult = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId) => {
      const root = window.__piElementMap[refId]?.deref();
      if (!root) return { error: "Element " + refId + " not found", code: "element_not_found" };
      const input = root.matches?.("input[type='file']") ? root : root.querySelector?.("input[type='file']");
      if (!input) return { error: "目标不是 input[type=file]，无法安全上传文件", code: "not_file_input" };
      if (input.disabled || input.getAttribute("aria-disabled") === "true") {
        return { error: "文件输入控件已禁用", code: "permission_denied" };
      }
      input.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
      input.setAttribute("data-blade-upload-target", "true");
      return { ok: true };
    },
    args: [parsed.refId],
  });
  const target = targetResult[0]?.result;
  if (target?.error) return target;

  const doc = await cdp(tabId, "DOM.getDocument", { depth: -1, pierce: true });
  const node = await cdp(tabId, "DOM.querySelector", {
    nodeId: doc.root.nodeId,
    selector: 'input[type="file"][data-blade-upload-target="true"]',
  });
  if (!node?.nodeId) return { error: "无法定位文件输入控件", code: "not_file_input" };
  try {
    await cdp(tabId, "DOM.setFileInputFiles", {
      nodeId: node.nodeId,
      files: [pathCheck.path],
    });
  } catch (e) {
    const message = e?.message || String(e);
    const code = /not.?found|no such file|cannot find|does not exist/i.test(message)
      ? "file_not_found"
      : "permission_denied";
    return { error: "文件上传失败：" + message, code };
  } finally {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, ...parsed.target },
        func: () => document.querySelectorAll('input[type="file"][data-blade-upload-target="true"]').forEach((node) => node.removeAttribute("data-blade-upload-target")),
      });
    } catch {}
  }

  const verify = await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: async (refId, expectedPath) => {
      const root = window.__piElementMap[refId]?.deref();
      const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
      const probeFile = (file) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ readable: true });
        reader.onerror = () => resolve({ readable: false, error: reader.error?.message || "read failed" });
        reader.readAsArrayBuffer(file.slice(0, Math.min(file.size, 1)));
      });
      const fileList = Array.from(input?.files || []);
      const probes = await Promise.all(fileList.map(probeFile));
      const files = fileList.map((file, index) => ({
        name: file.name,
        size: file.size,
        type: file.type,
        readable: probes[index]?.readable !== false,
        read_error: probes[index]?.error || "",
      }));
      const expectedName = String(expectedPath || "").split(/[\\/]/).filter(Boolean).pop() || "";
      return { files, expectedName };
    },
    args: [parsed.refId, pathCheck.path],
  });
  const uploadResult = verify[0]?.result || {};
  const uploaded = uploadResult.files || [];
  if (uploaded.length === 0) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: "文件上传失败：浏览器没有接收到任何文件。请确认该路径在浏览器宿主机上存在且可读。",
      code: "file_not_found",
    };
  }
  const unreadable = uploaded.find((file) => file.readable === false);
  if (unreadable) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: `文件上传失败：浏览器无法读取 ${unreadable.name}。${unreadable.read_error || "请确认该路径在浏览器宿主机上存在且可读。"}`,
      code: "file_not_found",
    };
  }
  if (uploadResult.expectedName && !uploaded.some((file) => file.name === uploadResult.expectedName)) {
    await clearUploadedInput(tabId, parsed);
    return {
      error: `文件上传失败：浏览器接收到的文件与请求路径不一致，期望 ${uploadResult.expectedName}，实际 ${uploaded.map((file) => file.name).join(", ")}`,
      code: "upload_failed",
    };
  }
  await chrome.scripting.executeScript({
    target: { tabId, ...parsed.target },
    func: (refId) => {
      const root = window.__piElementMap[refId]?.deref();
      const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
      input?.dispatchEvent(new Event("change", { bubbles: true }));
    },
    args: [parsed.refId],
  });
  return {
    success: true,
    method: "file_input_upload",
    uploaded,
    visual_target: visualTarget || undefined,
  };
}

async function clearUploadedInput(tabId, parsed) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const root = window.__piElementMap[refId]?.deref();
        const input = root?.matches?.("input[type='file']") ? root : root?.querySelector?.("input[type='file']");
        if (input) {
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
        window.dispatchEvent(new CustomEvent("blade-upload-clear", {
          detail: { refId, reason: "upload_failed" },
        }));
      },
      args: [parsed.refId],
    });
  } catch {}
}
