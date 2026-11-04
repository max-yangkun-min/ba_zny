// 定时任务页里 shadcn 下拉框的外观覆盖：组件默认尺寸比原页面手写控件小一号，
// 这里把它对齐回原来的 40px 高下拉框，避免换组件后页面观感变化。

/** 下拉框触发器：40px 高、6px 圆角、背景色底，聚焦时只变边框色（与原生 select 一致）。 */
export const SCHEDULED_SELECT_TRIGGER_CLASS =
  "w-full rounded-md border-border bg-background px-3 text-sm text-foreground focus-visible:border-ring focus-visible:ring-0 data-[size=default]:h-10 dark:bg-background dark:hover:bg-background"
