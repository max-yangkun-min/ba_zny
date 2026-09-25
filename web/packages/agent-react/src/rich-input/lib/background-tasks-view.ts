import type { BackgroundTask } from "@blade-hq/agent-client/internal"

/** 还没有结论的状态，永远留在主区。 */
export const LIVE_STATUSES = new Set(["starting", "running", "cancelling"])
/** 结束了但用户需要知道的状态，也留在主区，直到用户点「隐藏」。 */
export const ATTENTION_STATUSES = new Set(["failed", "lost"])
/** 只有这两个状态还来得及停：cancelling 已经在停了。 */
export const STOPPABLE_STATUSES = new Set(["starting", "running"])

/**
 * 后端 BgStatus 的全部取值，一个都不能漏——漏掉的会原样露出英文。
 * Record 而不是 if 链：加了新状态但忘了文案时，这里会直接编译失败。
 */
export const STATUS_LABELS: Record<BackgroundTask["status"], string> = {
  starting: "启动中",
  running: "运行中",
  cancelling: "停止中",
  succeeded: "已完成",
  cancelled: "已停止",
  failed: "失败",
  // 不是失败：平台只是不再能追踪这个进程，它可能还在跑。
  lost: "状态未知",
}

export function statusLabel(status: string) {
  return STATUS_LABELS[status as BackgroundTask["status"]] ?? status ?? "未知"
}

export function statusClass(status: string) {
  if (status === "failed") return "border-[hsl(var(--swf-danger)/0.35)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
  // 琥珀而不是红：状态未知的任务没有确定失败，用红色会让人以为它挂了。
  if (status === "lost") return "border-[hsl(var(--swf-warning)/0.35)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
  if (LIVE_STATUSES.has(status)) return "border-[hsl(var(--swf-border-strong))] bg-[hsl(var(--muted))] text-[hsl(var(--secondary-foreground))]"
  return "border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 text-[hsl(var(--muted-foreground))]"
}

/**
 * 主区只放需要用户现在关心的：还在跑的，加上结束了但出了问题的。
 *
 * 「隐藏」只是把它挪进历史，不让它凭空消失——刷新一下就全回来的清除没有意义。
 */
export function splitTasks(tasks: readonly BackgroundTask[], dismissed: readonly string[]) {
  const activeTasks: BackgroundTask[] = []
  const historyTasks: BackgroundTask[] = []
  let runningCount = 0
  for (const task of tasks) {
    const needsAttention = ATTENTION_STATUSES.has(task.status) && !dismissed.includes(task.id)
    if (LIVE_STATUSES.has(task.status)) {
      activeTasks.push(task)
      runningCount += 1
    } else if (needsAttention) activeTasks.push(task)
    else historyTasks.push(task)
  }
  historyTasks.sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0))
  // 角标只数 runningCount：异常也进主区，但它是"看一眼"而不是"还在占资源"，
  // 混进同一个数字会让用户以为还有东西在跑。
  return {
    activeTasks,
    historyTasks,
    runningCount,
    attentionCount: activeTasks.length - runningCount,
  }
}

export function entryLabel(runningCount: number, attentionCount: number, historyCount: number) {
  if (runningCount > 0) return `后台任务，${runningCount} 个运行中`
  if (attentionCount > 0) return `后台任务，${attentionCount} 个需要关注`
  return `后台任务，${historyCount} 条历史`
}

const DAY_FORMATTER = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" })
const TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" })

/**
 * 历史里跨天是常态，只给 HH:mm 分不出昨天还是今天，所以非当天补上日期。
 * `now` 可注入，测试才不用跟着真实时钟走。
 */
export function formatStartedAt(value: number | null | undefined, now: Date = new Date()) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "启动时间未知"
  }
  const started = new Date(value * 1000)
  const sameDay =
    started.getFullYear() === now.getFullYear() &&
    started.getMonth() === now.getMonth() &&
    started.getDate() === now.getDate()
  return sameDay
    ? TIME_FORMATTER.format(started)
    : `${DAY_FORMATTER.format(started)} ${TIME_FORMATTER.format(started)}`
}
