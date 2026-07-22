// src/bg/observe.js executeScreenshot 的响应契约测试（需求 1/2：单一缩放阶段 + displayed 尺寸）。
// 注入脚本 / OffscreenCanvas 无法在 node 原生跑：先 mock chrome 与 canvas 全局，再动态 import。
// 运行：node browser-extension/tests/bg-observe-screenshot.test.mjs
import assert from "node:assert/strict";

let capturedDrawSize = null;
let viewportMetrics = {
  viewport_width: 1411,
  viewport_height: 937,
  device_pixel_ratio: 2,
  visual_viewport_width: 1411,
  visual_viewport_height: 937,
};

// observe.js 间接 import cdp.js（顶层注册 chrome.debugger.onDetach），需先注入 chrome mock。
globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_t, method) => {
      if (method === "Page.captureScreenshot") return { data: "ZmFrZQ==" }; // "fake"
      return {};
    },
  },
  scripting: {
    executeScript: async () => [{ result: viewportMetrics }], // getViewportMetrics
  },
  tabs: { sendMessage: async () => {} }, // indicators
};

// 物理截图位图 = viewport × dpr = 2822 × 1874。
globalThis.createImageBitmap = async (blob) => {
  assert.equal(blob.type, "image/png");
  return { width: 2822, height: 1874, close() {} };
};
globalThis.fetch = async () => {
  throw new Error("screenshot decoding must not fetch a CSP-blocked data URL");
};
globalThis.OffscreenCanvas = class {
  constructor(w, h) {
    this.width = w;
    this.height = h;
  }
  getContext() {
    return {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "",
      drawImage: (_bmp, _x, _y, w, h) => {
        capturedDrawSize = { w, h };
      },
    };
  }
  async convertToBlob() {
    return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  }
};

const { executeScreenshot } = await import("../src/bg/observe.js");

let passed = 0;
const check = async (name, fn) => {
  capturedDrawSize = null;
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

await check("viewport 超 1280：响应带 displayed 尺寸且最长边 ≤ 1280", async () => {
  const r = await executeScreenshot(1, {});
  // displayed = computeDisplayedSize(1411, 937) = 1280 × 850
  assert.equal(r.displayed_width, 1280);
  assert.equal(r.displayed_height, 850);
  assert.ok(Math.max(r.displayed_width, r.displayed_height) <= 1280);
  // 坐标空间字段不变（契约稳定）
  assert.equal(r.coordinate_space, "viewport_css_pixel");
  assert.equal(r.viewport_width, 1411);
  assert.equal(r.viewport_height, 937);
  // 物理尺寸仍保留（screenshot_* = viewport × dpr）
  assert.equal(r.screenshot_width, 2822);
  // 实际重采样到 displayed 尺寸（消除第二段未知缩放）
  assert.deepEqual(capturedDrawSize, { w: 1280, h: 850 });
});

await check("viewport ≤ 1280：displayed = viewport，不放大", async () => {
  viewportMetrics = {
    viewport_width: 1000,
    viewport_height: 800,
    device_pixel_ratio: 1,
    visual_viewport_width: 1000,
    visual_viewport_height: 800,
  };
  const r = await executeScreenshot(1, {});
  assert.equal(r.displayed_width, 1000);
  assert.equal(r.displayed_height, 800);
});

console.log(`\nbg-observe-screenshot: ${passed} 项全部通过`);
