// 低版本浏览器构建（VITE_LEGACY_BROWSERS=1，见 docs/legacy-browser-build.md）专用：补齐 Chromium 90 / Firefox 78 缺少、而产物里用到的运行时 API。
// 语法降级由 vite 的 build.target 负责，这里只管 API。
//
// 这个文件会被单独打成 IIFE，由 index.html 里的普通 <script> 引入，而不是被入口 import：
// Vite 会把入口静态依赖的 chunk 排在入口体之前执行，import 进来的 polyfill 赶不上它们顶层的调用。
import "core-js/actual/array/at"
import "core-js/actual/string/at"
import "core-js/actual/typed-array/at"
import "core-js/actual/object/has-own"
import "core-js/actual/structured-clone"
import "core-js/actual/array/find-last"
import "core-js/actual/array/find-last-index"
import "core-js/actual/array/to-sorted"
import "core-js/actual/array/to-reversed"
import "core-js/actual/array/to-spliced"
import "core-js/actual/array/with"
import "core-js/actual/aggregate-error"
import "core-js/actual/promise/all-settled"
import "core-js/actual/promise/any"
import "core-js/actual/promise/with-resolvers"
import "core-js/actual/string/replace-all"
import "core-js/actual/object/group-by"
import "@formatjs/intl-segmenter/polyfill.js"

// crypto.randomUUID：Chrome 92+ 才有，且只在安全上下文（https / localhost）暴露；内网 http 部署拿不到。
const cryptoRef = globalThis.crypto as (Crypto & { randomUUID?: () => string }) | undefined
if (cryptoRef && typeof cryptoRef.randomUUID !== "function") {
  cryptoRef.randomUUID = () => {
    const bytes = cryptoRef.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte: number) => byte.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
}

// WeakRef / FinalizationRegistry：Firefox 78 没有，core-js 也不提供（需要 GC 配合）。
// 用强引用顶替：只影响内存回收时机，不影响功能。
const legacyGlobal = globalThis as unknown as Record<string, unknown>
if (typeof legacyGlobal.WeakRef !== "function") {
  legacyGlobal.WeakRef = class WeakRefShim<T extends object> {
    private readonly target: T
    constructor(target: T) {
      this.target = target
    }
    deref(): T {
      return this.target
    }
  }
}
if (typeof legacyGlobal.FinalizationRegistry !== "function") {
  legacyGlobal.FinalizationRegistry = class FinalizationRegistryShim {
    register(): void {}
    unregister(): boolean {
      return false
    }
  }
}
