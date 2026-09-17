import type { Plugin } from "vite"

/**
 * 保住 shiki 依赖（`oniguruma-to-es`、`regex`）里的 RegExp 特性探测。
 *
 * 两个库用这种写法探测运行时是否支持 `v` 标志（Chrome 112）与内联修饰符
 * `(?i:)`（Chrome 125）：
 *
 *   (() => { try { new RegExp("", "v") } catch { return false } return true })()
 *
 * rolldown 认定字面量参数的 `new RegExp(...)` 无副作用，未被使用就删掉，try 块空了，
 * 整个探测被折叠成常量 `true`（与是否压缩无关）。产物于是无条件按 ES2025 目标生成
 * 正则：Chrome 103–111 在 chunk 加载时 `new RegExp(..., "v")` 直接抛
 * `Invalid flags`，103–124 遇到 `(?i:)` 抛 SyntaxError——都在我们声明支持的
 * `Chrome >= 103` 基线之内。
 *
 * 改成 `new globalThis.RegExp(...)` 后，打包器无法证明这次属性读取与调用没有副作用，
 * 探测留到运行时执行。只改这两个包，且只改 try 块里的探测。
 */
const TARGET_MODULE = /[\\/]node_modules[\\/](?:oniguruma-to-es|regex)[\\/]/
const DETECTION_CALL = /try\s*\{\s*new RegExp\(/g

/** 被折叠后的形态：探测结果变成了字面量。出现即说明本插件没生效。 */
const FOLDED_DETECTION = /\b(?:unicodeSets|flagGroups)\s*:\s*(?:!0|true)\b/

export function keepRegExpFeatureDetection(code: string): string | null {
  const next = code.replace(DETECTION_CALL, "try{new globalThis.RegExp(")
  return next === code ? null : next
}

export function hasFoldedRegExpDetection(code: string): boolean {
  return FOLDED_DETECTION.test(code)
}

export function keepRegExpFeatureDetectionPlugin(): Plugin {
  return {
    name: "keep-regexp-feature-detection",
    enforce: "pre",
    transform(code, id) {
      if (!TARGET_MODULE.test(id)) return null
      const next = keepRegExpFeatureDetection(code)
      return next === null ? null : { code: next, map: null }
    },
    // 依赖升级后探测的写法可能变，上面的替换会悄悄失效。与其再发一次「只在老内核上白屏」的
    // 包，不如让构建当场失败。
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type === "chunk" && hasFoldedRegExpDetection(chunk.code)) {
          const hint = "检查 keep-regexp-feature-detection 的匹配模式是否还对得上依赖的源码。"
          this.error(`${fileName}: RegExp 特性探测被折叠成了常量，低于 Chrome 125 的浏览器会在这里抛错。${hint}`)
        }
      }
    },
  }
}
