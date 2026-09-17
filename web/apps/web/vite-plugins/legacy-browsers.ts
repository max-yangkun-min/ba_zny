/**
 * 低版本浏览器构建（opt-in）：`VITE_LEGACY_BROWSERS=1 pnpm --filter @agent/web build`。
 *
 * 默认基线是 Chrome 103（见 web/package.json 的 browserslist 与 eslint compat 检查），这个开关
 * 不改变它。它面向只能使用旧内核的终端（实测 Chromium 90、Firefox 78 ESR），让同一份源码
 * 额外产出一份能在这些内核上解析的产物。说明见 docs/legacy-browser-build.md。
 */
export const LEGACY_BROWSER_TARGETS = ["chrome90", "firefox78"]

export const DEFAULT_BROWSER_TARGET = "chrome103"

export function isLegacyBrowserBuild(env: Record<string, string | undefined> = process.env): boolean {
  return env.VITE_LEGACY_BROWSERS === "1"
}

export function resolveBrowserTarget(env: Record<string, string | undefined> = process.env): string | string[] {
  return isLegacyBrowserBuild(env) ? LEGACY_BROWSER_TARGETS : DEFAULT_BROWSER_TARGET
}
