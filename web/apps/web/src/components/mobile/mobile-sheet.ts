/**
 * 移动端抽屉与全屏预览的遮罩：比 Sheet 默认的遮罩更深、模糊更重，沿用迁移前的外观。
 * `supports-backdrop-filter:` 那一条要一起覆盖，否则 Sheet 默认的 `backdrop-blur-xs` 会在支持
 * backdrop-filter 的浏览器里压过这里的 `backdrop-blur-sm`。
 */
export const MOBILE_SHEET_OVERLAY_CLASS =
  "bg-black/40 backdrop-blur-sm supports-backdrop-filter:backdrop-blur-sm"
