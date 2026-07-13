// src/bg/actions/upload.js 的行为锁定测试（background.js 模块化重构安全网）。
// isSafeUploadPath 为纯函数直接断言；executeUpload 按注入函数源码 + CDP method 路由，
// 覆盖路径校验、目标非 file input、CDP setFileInputFiles、回读验证成功/未收到文件等分支。
// 运行：node browser-extension/tests/bg-actions-upload.test.mjs
import assert from "node:assert/strict";

let cdpResults = {}; // method -> 返回值
let cdpCalls = [];
let targetResult = { ok: true }; // 标记 upload 目标脚本
let verifyResult = { files: [{ name: "b.txt", size: 10, type: "", readable: true }], expectedName: "b.txt" };

globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_target, method, params) => {
      cdpCalls.push({ method, params });
      if (method in cdpResults) return cdpResults[method];
      return {};
    },
  },
  scripting: {
    executeScript: async ({ func }) => {
      const s = String(func);
      if (s.includes("removeAttribute")) return [{ result: undefined }]; // finally 清理标记
      if (s.includes("data-blade-upload-target")) return [{ result: targetResult }]; // 定位并打标
      if (s.includes("probeFile") || s.includes("FileReader")) return [{ result: verifyResult }]; // 回读验证
      return [{ result: coordsResult }]; // moveCursorToUploadTarget / moveCursorToRef
    },
  },
  tabs: { sendMessage: async () => {} },
};
let coordsResult = { x: 100, y: 200 };

const { isSafeUploadPath, executeUpload } = await import("../src/bg/actions/upload.js");

const okCdp = () => ({
  "DOM.getDocument": { root: { nodeId: 1 } },
  "DOM.querySelector": { nodeId: 2 },
  "DOM.setFileInputFiles": {},
});

let passed = 0;
const check = async (name, fn) => {
  cdpCalls = [];
  cdpResults = okCdp();
  targetResult = { ok: true };
  verifyResult = { files: [{ name: "b.txt", size: 10, type: "", readable: true }], expectedName: "b.txt" };
  coordsResult = { x: 100, y: 200 };
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

// ---- isSafeUploadPath 纯函数 ----

await check("isSafeUploadPath：空/通配符/目录/合法", () => {
  assert.equal(isSafeUploadPath("").ok, false);
  assert.equal(isSafeUploadPath("").code, "file_not_found");
  assert.equal(isSafeUploadPath("/a/*.txt").code, "permission_denied");
  assert.equal(isSafeUploadPath("/a/b?").code, "permission_denied");
  assert.equal(isSafeUploadPath("/a/dir/").code, "permission_denied");
  assert.deepEqual(isSafeUploadPath("  /a/b.txt  "), { ok: true, path: "/a/b.txt" });
});

// ---- executeUpload ----

await check("upload 缺 ref_id → element_not_found", async () => {
  const r = await executeUpload(1, { path: "/a/b.txt" });
  assert.deepEqual(r, { error: "upload requires ref_id", code: "element_not_found" });
});

await check("upload 路径非法 → 透传 pathCheck", async () => {
  const r = await executeUpload(1, { ref_id: "ref_1", path: "/a/*.txt" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "permission_denied");
});

await check("upload 成功 → CDP 写入并回读校验通过", async () => {
  const r = await executeUpload(1, { ref_id: "ref_1", path: "/a/b.txt" });
  assert.equal(r.success, true);
  assert.equal(r.method, "file_input_upload");
  assert.deepEqual(r.uploaded.map((f) => f.name), ["b.txt"]);
  const setFiles = cdpCalls.find((c) => c.method === "DOM.setFileInputFiles");
  assert.deepEqual(setFiles.params.files, ["/a/b.txt"]);
});

await check("upload 目标非 file input → 透传错误", async () => {
  targetResult = { error: "目标不是 input[type=file]，无法安全上传文件", code: "not_file_input" };
  const r = await executeUpload(1, { ref_id: "ref_1", path: "/a/b.txt" });
  assert.equal(r.code, "not_file_input");
  assert.equal(cdpCalls.some((c) => c.method === "DOM.setFileInputFiles"), false);
});

await check("upload 浏览器未收到文件 → file_not_found", async () => {
  verifyResult = { files: [], expectedName: "b.txt" };
  const r = await executeUpload(1, { ref_id: "ref_1", path: "/a/b.txt" });
  assert.equal(r.code, "file_not_found");
});

await check("upload 名称不一致 → upload_failed", async () => {
  verifyResult = { files: [{ name: "other.txt", size: 1, type: "", readable: true }], expectedName: "b.txt" };
  const r = await executeUpload(1, { ref_id: "ref_1", path: "/a/b.txt" });
  assert.equal(r.code, "upload_failed");
});

console.log(`\nbg-actions-upload: ${passed} 项全部通过`);
