// src/bg/actions/drag.js 的行为锁定测试（background.js 模块化重构安全网）。
// 注入脚本无法在 node 跑；覆盖纯路径/命中助手，以及 executeDrag 坐标编排：
// 参数校验、控制层拦截、CDP 派发与排序命中校验。
// 运行：node browser-extension/tests/bg-actions-drag.test.mjs
import assert from "node:assert/strict";

let cdpCalls = [];
let hitResult = { code: "ok", hit: {}, clickable: {} }; // hitTestPoint 返回值
let orderResults = []; // getDragOrderSignatureFromPoint 依次返回
let orderDefault = null;

// 按注入函数源码路由，稳定应对 drag 编排中数量众多、次序敏感的 executeScript。
globalThis.chrome = {
  debugger: {
    onDetach: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_target, method, params) => {
      cdpCalls.push({ method, params });
      return {};
    },
  },
  scripting: {
    executeScript: async ({ func }) => {
      const src = String(func);
      if (src.includes("container_rect")) {
        return [{ result: orderResults.length ? orderResults.shift() : orderDefault }];
      }
      if (src.includes("DataTransfer") && src.includes("dragstart")) {
        return [{ result: { ok: true } }]; // performDomPointerDrag 兜底
      }
      if (src.includes("is_large_container")) {
        return [{ result: hitResult }]; // hitTestPoint
      }
      if (src.includes("bestPointIn") || src.includes("findDragHandle")) {
        return [{ result: { point: { x: 1, y: 1 }, hit: {} } }]; // resolveViewportPoint ref 模式（坐标测试不触发）
      }
      if (src.includes("layout_seq")) {
        return [{ result: { url: "about:blank", layout_seq: 1 } }]; // getCoordinateEpoch
      }
      return [{ result: { viewport_width: 1200, viewport_height: 800, visual_viewport_width: 1200, visual_viewport_height: 800 } }]; // getViewportMetrics
    },
  },
  tabs: { sendMessage: async () => {} },
};

const {
  executeDrag,
  orderChanged,
  coordinateEpochChanged,
  linearDragPath,
  buildRealDragPath,
  buildRetargetPath,
  formatPathPoint,
  activationPoint,
} = await import("../src/bg/actions/drag.js");
const { normalizeViewportPoint } = await import("../src/bg/geometry.js");

let passed = 0;
const check = async (name, fn) => {
  cdpCalls = [];
  hitResult = { code: "ok", hit: {}, clickable: {} };
  orderResults = [];
  orderDefault = null;
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};
const mouseEvents = () => cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent");
const mouseTypes = () => mouseEvents().map((e) => e.params.type);

// ---- 纯助手 ----

await check("orderChanged：顺序变化 / 不变 / 空", () => {
  assert.equal(orderChanged({ items: ["A", "B"] }, { items: ["B", "A"] }), true);
  assert.equal(orderChanged({ items: ["A", "B"] }, { items: ["A", "B"] }), false);
  assert.equal(orderChanged({ items: [] }, { items: ["A"] }), false);
  assert.equal(orderChanged(null, { items: ["A"] }), false);
});

await check("coordinateEpochChanged：字段差异触发，完全一致不触发", () => {
  const ep = {
    url: "a", scroll_x: 0, scroll_y: 0, viewport_width: 1200, viewport_height: 800,
    visual_viewport_width: 1200, visual_viewport_height: 800,
    visual_viewport_offset_left: 0, visual_viewport_offset_top: 0,
    visual_viewport_scale: 1, layout_seq: 1,
  };
  assert.equal(coordinateEpochChanged(ep, { ...ep }), false);
  assert.equal(coordinateEpochChanged(ep, { ...ep, layout_seq: 2 }), true);
  assert.equal(coordinateEpochChanged(ep, { ...ep, scroll_y: 40 }), true);
  assert.equal(coordinateEpochChanged(ep, { ...ep, url: "b" }), true);
});

await check("linearDragPath：等分插值，index 从 1", () => {
  const path = linearDragPath({ x: 0, y: 0 }, { x: 10, y: 0 }, 2);
  assert.deepEqual(path, [
    { x: 5, y: 0, index: 1 },
    { x: 10, y: 0, index: 2 },
  ]);
});

await check("buildRealDragPath：start/activate 开头，末点为 hover，长度 2+steps", () => {
  const path = buildRealDragPath({ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 100, y: 0 }, 4);
  assert.equal(path.length, 6);
  assert.equal(path[0].kind, "start");
  assert.equal(path[1].kind, "activate");
  assert.equal(path[path.length - 1].kind, "hover");
  assert.deepEqual(path.map((p) => p.index), [0, 1, 2, 3, 4, 5]);
});

await check("buildRetargetPath：末点为 retarget_hover", () => {
  const path = buildRetargetPath({ x: 0, y: 0 }, { x: 20, y: 0 }, 3);
  assert.equal(path[path.length - 1].kind, "retarget_hover");
  assert.ok(path.slice(0, -1).every((p) => p.kind === "retarget"));
});

await check("formatPathPoint：坐标取整，缺省 kind 为空串", () => {
  assert.deepEqual(formatPathPoint({ x: 1.6, y: 2.4 }), { x: 2, y: 2, kind: "" });
  assert.deepEqual(formatPathPoint({ x: 3, y: 4, kind: "travel" }), { x: 3, y: 4, kind: "travel" });
});

await check("activationPoint：沿方向前移，距离夹在 [10,18]", () => {
  assert.deepEqual(activationPoint({ x: 0, y: 0 }, { x: 100, y: 0 }), { x: 10, y: 0 });
  const far = activationPoint({ x: 0, y: 0 }, { x: 1000, y: 0 });
  assert.equal(far.x, 18); // 1000*0.08=80 → 夹到 18
});

await check("normalizeViewportPoint：夹取到视口并取整", () => {
  const m = { visual_viewport_width: 1200, visual_viewport_height: 800 };
  assert.deepEqual(normalizeViewportPoint(-5, 5000, m), { x: 1, y: 799 });
  assert.deepEqual(normalizeViewportPoint(600.4, 400.6, m), { x: 600, y: 401 });
});

// ---- executeDrag 编排 ----

await check("传入 ref 参数 → 拒绝，要求坐标", async () => {
  const r = await executeDrag(1, { from_x: 1, from_y: 1, to_x: 2, to_y: 2, item_ref: "e1" });
  assert.equal(r.code, "drag_requires_coordinates");
  assert.deepEqual(r.unsupported_args, ["item_ref"]);
  assert.equal(mouseEvents().length, 0);
});

await check("缺 from 坐标 → invalid_args", async () => {
  const r = await executeDrag(1, { to_x: 2, to_y: 2 });
  assert.equal(r.code, "invalid_args");
  assert.match(r.error, /from-x/);
});

await check("缺 to 坐标 → invalid_args", async () => {
  const r = await executeDrag(1, { from_x: 1, from_y: 1 });
  assert.equal(r.code, "invalid_args");
  assert.match(r.error, /to-x/);
});

await check("坐标命中控制层 → 拦截，不派发拖拽", async () => {
  hitResult = { code: "blade_control_overlay" };
  const r = await executeDrag(1, { from_x: 10, from_y: 10, to_x: 200, to_y: 200 });
  assert.equal(r.code, "blade_control_overlay");
  assert.equal(mouseEvents().length, 0);
});

await check("坐标拖拽使排序变化 → success 且 verified", async () => {
  orderResults = [{ items: ["A", "B"] }, { items: ["B", "A"] }]; // before / after
  const r = await executeDrag(1, { from_x: 10, from_y: 20, to_x: 300, to_y: 400 });
  assert.equal(r.success, true);
  assert.equal(r.verified, true);
  assert.equal(r.code, "drag_order_changed");
  const types = mouseTypes();
  assert.ok(types.includes("mousePressed"));
  assert.ok(types.includes("mouseReleased"));
});

await check("坐标拖拽但排序未变 → 派发成功但标记未验证", async () => {
  orderDefault = { items: ["A", "B"] }; // 前后一致 → 未变
  const r = await executeDrag(1, { from_x: 10, from_y: 20, to_x: 300, to_y: 400 });
  assert.equal(r.success, true);
  assert.equal(r.verified, false);
  assert.equal(r.code, "drag_dispatched_but_order_unchanged");
});

console.log(`\nbg-actions-drag: ${passed} 项全部通过`);
