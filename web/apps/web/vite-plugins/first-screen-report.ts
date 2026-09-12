import { writeFileSync } from "node:fs"
import type { Plugin } from "vite"

/**
 * 构建时把产物模块图写成一份结构化报告，供 scripts/check-first-screen-size.mjs 判定首屏。
 *
 * 为什么必须有它：首屏体积的判据是「入口递归静态 import 到的 chunk 里到底装了哪个库」。
 * 产物文件名带内容 hash（`editor.api2-B6x54YgN.js`），按文件名断言等于把结论建在一个
 * 每次构建都会变的字符串上；`App.tsx` 文本 grep 更是只反映源码、看不到 tree shaking 和
 * 分组结果。这里记的是 bundler 自己认账的 chunk → 源模块 id 归属，以及静态/动态依赖边。
 *
 * 报告写在 dist 之外：它只是给校验脚本读的中间产物，不该跟着前端产物进镜像。
 *
 * 覆盖范围的已知边界：worker 产物由 Vite 的独立子构建产出，不经过本插件的
 * `generateBundle`（实测主构建只调用一次），因此报告里没有 worker 的模块归属。
 * 校验脚本改为直接看首屏 chunk 源码里的 `new Worker(...)` 引用，遇到就要求人工确认。
 */
export const FIRST_SCREEN_REPORT_FILE = "first-screen-report.json"

export function firstScreenReport(): Plugin {
  return {
    name: "blade:first-screen-report",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks: Record<
        string,
        { imports: string[]; dynamicImports: string[]; modules: string[] }
      > = {}

      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue
        chunks[fileName] = {
          imports: [...output.imports],
          dynamicImports: [...output.dynamicImports],
          modules: Object.keys(output.modules),
        }
      }

      writeFileSync(
        new URL(`../${FIRST_SCREEN_REPORT_FILE}`, import.meta.url),
        `${JSON.stringify({ chunks }, null, 0)}\n`,
      )
    },
  }
}
