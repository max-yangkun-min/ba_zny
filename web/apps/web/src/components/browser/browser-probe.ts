/** 浏览器镜像探测：状态码语义与轮询停手条件。 */

export const BROWSER_POLL_FAIL_LIMIT = 3
/** health 探测对启动期 502 再试几次；不含首次，共 3 枪。 */
export const BROWSER_HEALTH_RETRY_LIMIT = 2
const POLL_OK_INTERVAL_MS = 3000
const POLL_BACKOFF_CAP_MS = 30_000
/** 休眠期间的后台自愈探测间隔——不必太密：只有智能体发起新动作、后端
 *  self-heal 重新拉起 browserd 后才可能恢复，用户在这中间不会手动点。 */
export const BROWSER_DORMANT_RECHECK_INTERVAL_MS = 5000

export function statusOf(error: unknown): number | undefined {
  return (error as { status?: number })?.status
}

export function isBrowserDormantError(error: unknown): boolean {
  return statusOf(error) === 410
}

export function isBrowserUnavailableError(error: unknown): boolean {
  const status = statusOf(error)
  return status === 502 || status === 503
}

/** RightPanel：200 / 启动中 503 / 已休眠 410 都挂标签。404 才是本会话没有浏览器。 */
export function browserHealthShowsTab(ok: boolean, status?: number): boolean {
  return ok || status === 503 || status === 410
}

/** 端口已落盘、进程还没起来时会先打出 502，这不是永久失败。 */
export function browserHealthRetryable(status?: number): boolean {
  return status === 502
}

export function nextBrowserPollDelayMs(consecutiveFailures: number): number | null {
  if (consecutiveFailures >= BROWSER_POLL_FAIL_LIMIT) return null
  if (consecutiveFailures <= 0) return POLL_OK_INTERVAL_MS
  return Math.min(POLL_OK_INTERVAL_MS * 2 ** (consecutiveFailures - 1), POLL_BACKOFF_CAP_MS)
}
