import { executeScript } from "../control.js";
import { parseFrameRef } from "../util.js";
import { moveCursorToRef } from "./cursor.js";

export async function executeScroll(tabId, args) {
  if (args.ref_id) {
    const parsed = parseFrameRef(args.ref_id);
    await moveCursorToRef(tabId, args.ref_id);
    const result = await executeScript({
      target: { tabId, ...parsed.target },
      func: (refId) => {
        const el = window.__piElementMap[refId]?.deref();
        if (!el) return { error: "Element " + refId + " not found", code: "element_not_found" };
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        return { success: true };
      },
      args: [parsed.refId],
    });
    const res = result?.[0]?.result;
    if (res?.error) return res;
  } else {
    await executeScript({
      target: { tabId },
      func: (dx, dy) => window.scrollBy({ left: dx || 0, top: dy || 0, behavior: "smooth" }),
      args: [args.x || 0, args.y || args.pixels || 300],
    });
  }
  return { success: true };
}
